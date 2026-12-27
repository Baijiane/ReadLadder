//! P1-04: formal anchor.v1 validation and highlight persistence.
//! Anchor JSON is the canonical anchor snapshot; quote/quote_hash are
//! denormalized columns written from it in the same transaction.

use crate::db;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

pub const ANCHOR_SCHEMA_VERSION: &str = "anchor.v1";
pub const PDFJS_VERSION: &str = "6.5.438";
pub const ANCHOR_GENERATOR_VERSION: &str = "anchor-v1";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorRecord {
    pub id: String,
    pub document_id: String,
    pub quote: String,
    pub quote_hash: String,
    pub anchor_json: Value,
    pub kind: String,
    /// Display style: highlight | underline | note. `underline` rows are
    /// stored with kind = "highlight" (the legacy kind CHECK is untouched).
    pub annotation_style: String,
    pub is_intensive: bool,
    pub is_favorite: bool,
    pub guess_text: Option<String>,
    pub note: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnchorError {
    pub kind: String,
    pub message: String,
}

impl AnchorError {
    fn new(kind: &str, message: impl Into<String>) -> Self {
        Self { kind: kind.to_string(), message: message.into() }
    }
}

impl fmt::Display for AnchorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for AnchorError {}
pub type AnchorResult<T> = Result<T, AnchorError>;

fn err(kind: &str, context: &str, e: impl fmt::Display) -> AnchorError {
    AnchorError::new(kind, format!("{context}: {e}"))
}

pub fn normalize_compare(text: &str) -> String {
    // Rust side mirrors NFKC where available through JS; for structural anchor
    // validation we compare collapsed whitespace. Ligature/NFKC exact checks
    // are performed in the capture path and geometry evidence.
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn as_f64(value: &Value, field: &str) -> AnchorResult<f64> {
    value.get(field).and_then(Value::as_f64).ok_or_else(|| {
        AnchorError::new("invalid_anchor", format!("{field} must be a finite number"))
    })
}

fn as_i64(value: &Value, field: &str) -> AnchorResult<i64> {
    value.get(field).and_then(Value::as_i64).ok_or_else(|| {
        AnchorError::new("invalid_anchor", format!("{field} must be an integer"))
    })
}

fn validate_anchor(
    document_id: &str,
    document_sha256: &str,
    page_count: i64,
    anchor: &Value,
) -> AnchorResult<String> {
    let invalid = |msg: &str| AnchorError::new("invalid_anchor", msg.to_string());
    if anchor.get("schema_version").and_then(Value::as_str) != Some(ANCHOR_SCHEMA_VERSION) {
        return Err(invalid("schema_version must be anchor.v1"));
    }
    if anchor.get("document_id").and_then(Value::as_str) != Some(document_id) {
        return Err(invalid("document_id does not match the target document"));
    }
    if anchor.get("document_sha256").and_then(Value::as_str) != Some(document_sha256) {
        return Err(invalid("document_sha256 does not match the stored document"));
    }
    if anchor.get("pdfjs_version").and_then(Value::as_str) != Some(PDFJS_VERSION) {
        return Err(invalid("pdfjs_version must be 6.5.438"));
    }
    if anchor.get("extractor_version").and_then(Value::as_str).unwrap_or("").trim().is_empty() {
        return Err(invalid("extractor_version is required"));
    }
    let page_index = as_i64(anchor, "page_index")?;
    if page_index < 1 || page_index > page_count {
        return Err(invalid("page_index outside document page range"));
    }
    let quote = anchor.get("quote").and_then(Value::as_str).ok_or_else(|| invalid("quote is required"))?;
    if quote.trim().is_empty() {
        return Err(invalid("quote must not be empty"));
    }
    let quote_hash = anchor.get("quote_hash").and_then(Value::as_str).ok_or_else(|| invalid("quote_hash is required"))?;
    if quote_hash.len() != 64 || quote_hash != db::sha256_hex(quote.as_bytes()) {
        return Err(invalid("quote_hash does not match quote bytes"));
    }
    let segments = anchor.get("segments").and_then(Value::as_array).ok_or_else(|| invalid("segments must be an array"))?;
    if segments.len() != 1 {
        return Err(invalid("Phase 1 accepts exactly one page segment; cross-page selections are not supported"));
    }
    let segment = &segments[0];
    if as_i64(segment, "page_index")? != page_index {
        return Err(invalid("segment page_index must equal top-level page_index"));
    }
    let vp = segment.get("base_viewport").ok_or_else(|| invalid("base_viewport is required"))?;
    if as_f64(vp, "width")? <= 0.0 || as_f64(vp, "height")? <= 0.0 {
        return Err(invalid("base_viewport dimensions must be positive"));
    }
    let rotation = as_i64(vp, "rotation")?;
    if !matches!(rotation, 0 | 90 | 180 | 270) {
        return Err(invalid("base_viewport rotation must be 0/90/180/270"));
    }
    // Start / end text anchors.
    for name in ["start", "end"] {
        let point = segment.get(name).ok_or_else(|| invalid("start/end point is required"))?;
        if as_i64(point, "item_index")? < 0 || as_i64(point, "char_offset")? < 0 || as_i64(point, "line_index")? < 0 {
            return Err(invalid("start/end item_index, char_offset and line_index must be non-negative"));
        }
    }
    let text_items = segment.get("text_items").and_then(Value::as_array).ok_or_else(|| invalid("text_items is required"))?;
    if text_items.is_empty() {
        return Err(invalid("text_items must not be empty"));
    }
    let mut previous_item: Option<i64> = None;
    for item in text_items {
        let item_index = as_i64(item, "item_index")?;
        let cs = as_i64(item, "char_start")?;
        let ce = as_i64(item, "char_end")?;
        let text = item.get("text").and_then(Value::as_str).unwrap_or("");
        if item_index < 0 || cs < 0 || ce < cs || text.encode_utf16().count() as i64 != ce - cs {
            return Err(invalid("text_items range/text is inconsistent"));
        }
        if let Some(prev) = previous_item {
            if item_index < prev {
                return Err(invalid("text_items must be in increasing item_index order"));
            }
        }
        previous_item = Some(item_index);
    }
    let lines = segment.get("lines").and_then(Value::as_array).ok_or_else(|| invalid("lines is required"))?;
    if lines.is_empty() {
        return Err(invalid("lines must not be empty"));
    }
    let rects = segment.get("rects").and_then(Value::as_array).ok_or_else(|| invalid("rects is required"))?;
    if rects.is_empty() {
        return Err(invalid("rects must not be empty"));
    }
    for (i, rect) in rects.iter().enumerate() {
        if rect.get("source").and_then(Value::as_str) != Some("range_client_rect") {
            return Err(invalid("Phase 1 accepts only range_client_rect rects (text_item_geometry is disabled)"));
        }
        let x = as_f64(rect, "x")?;
        let y = as_f64(rect, "y")?;
        let w = as_f64(rect, "w")?;
        let h = as_f64(rect, "h")?;
        if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) || w <= 0.0 || h <= 0.0 || x + w > 1.001 || y + h > 1.001 {
            return Err(invalid("rect is outside normalized base viewport"));
        }
        let line_index = as_i64(rect, "line_index")?;
        if line_index < 0 || line_index >= lines.len() as i64 {
            return Err(invalid("rect line_index references a missing line"));
        }
        let _ = i;
    }
    let mut line_texts = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if as_i64(line, "line_index")? != i as i64 {
            return Err(invalid("line_index must be contiguous from 0"));
        }
        if line.get("rect_source").and_then(Value::as_str) != Some("range_client_rect") {
            return Err(invalid("line rect_source must be range_client_rect"));
        }
        let indexes = line.get("rect_indexes").and_then(Value::as_array).ok_or_else(|| invalid("line rect_indexes is required"))?;
        if indexes.is_empty() {
            return Err(invalid("each line must reference at least one rect"));
        }
        for idx in indexes {
            let idx = idx.as_u64().ok_or_else(|| invalid("rect index must be an integer"))? as usize;
            if idx >= rects.len() {
                return Err(invalid("line rect index out of range"));
            }
        }
        let text = line.get("text").and_then(Value::as_str).ok_or_else(|| invalid("line text is required"))?;
        line_texts.push(text.to_string());
        for name in ["start", "end"] {
            let p = line.get(name).ok_or_else(|| invalid("line start/end required"))?;
            if as_i64(p, "item_index")? < 0 || as_i64(p, "char_offset")? < 0 {
                return Err(invalid("line start/end offsets must be non-negative"));
            }
        }
    }
    let joined = line_texts.join("\n");
    if normalize_compare(&joined) != normalize_compare(quote) {
        return Err(invalid("lines[].text joined with \\n does not match quote after normalize_compare"));
    }
    Ok(quote.to_string())
}

fn map_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<AnchorRecord> {
    let raw: String = row.get(4)?;
    let anchor_json: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    Ok(AnchorRecord {
        id: row.get(0)?,
        document_id: row.get(1)?,
        quote: row.get(2)?,
        quote_hash: row.get(3)?,
        anchor_json,
        kind: row.get(5)?,
        annotation_style: row.get(12)?,
        is_intensive: row.get::<_, i64>(6)? != 0,
        is_favorite: row.get::<_, i64>(7)? != 0,
        guess_text: row.get(8)?,
        note: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn record_columns() -> &'static str {
    "id, document_id, quote, quote_hash, anchor_json, kind, is_intensive, is_favorite, guess_text, note, created_at, updated_at, annotation_style"
}

fn save_record(
    conn: &mut Connection,
    document_id: &str,
    anchor: &Value,
    kind: &str,
    note: Option<&str>,
    guess_text: Option<&str>,
    annotation_style: &str,
) -> AnchorResult<AnchorRecord> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT sha256, page_count FROM documents WHERE id = ?1",
            params![document_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| err("db", "query document", e))?;
    let (sha, page_count) = row.ok_or_else(|| AnchorError::new("not_found", "document not found"))?;
    let quote = validate_anchor(document_id, &sha, page_count, anchor)?;
    let quote_hash = db::sha256_hex(quote.as_bytes());
    let anchor_json = serde_json::to_string(anchor).map_err(|e| err("serialize", "serialize anchor", e))?;
    let now_nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let seed = format!("{anchor_json}|{now_nanos}|{}", std::process::id());
    let id = format!("hl_{}", &db::sha256_hex(seed.as_bytes())[..24]);
    conn.execute(
        "INSERT INTO highlights (id, document_id, session_id, block_id, quote, quote_hash, anchor_json, kind, guess_text, note, annotation_style)
         VALUES (?1, ?2, NULL, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![id, document_id, quote, quote_hash, anchor_json, kind, guess_text, note, annotation_style],
    )
    .map_err(|e| err("db", "insert highlight", e))?;
    get_anchor(conn, &id)?.ok_or_else(|| AnchorError::new("db", "inserted highlight not found"))
}

pub fn save_anchor(
    conn: &mut Connection,
    document_id: &str,
    anchor: &Value,
    kind: Option<&str>,
    note: Option<&str>,
    guess_text: Option<&str>,
) -> AnchorResult<AnchorRecord> {
    let kind = kind.unwrap_or("highlight");
    if !matches!(kind, "highlight" | "note") {
        return Err(AnchorError::new("invalid_anchor", "kind must be highlight or note"));
    }
    let style = if kind == "note" { "note" } else { "highlight" };
    save_record(conn, document_id, anchor, kind, note, guess_text, style)
}

/// v0.6 annotation save: highlight / underline / note.
///
/// `style` (preferred) decides the display style; `kind` is kept for callers
/// that still send highlight/note. Storage invariant: underline rows use
/// kind = "highlight" + annotation_style = "underline"; note rows use
/// kind = "note" + annotation_style = "note".
pub fn save_annotation(
    conn: &mut Connection,
    document_id: &str,
    anchor: &Value,
    kind: Option<&str>,
    note: Option<&str>,
    guess_text: Option<&str>,
    style: Option<&str>,
) -> AnchorResult<AnchorRecord> {
    let explicit_kind = kind.map(str::trim).filter(|s| !s.is_empty());
    if let Some(kind_raw) = explicit_kind {
        if !matches!(kind_raw, "highlight" | "note") {
            return Err(AnchorError::new(
                "invalid_annotation",
                format!("kind 必须是 highlight 或 note，收到 {kind_raw}"),
            ));
        }
    }
    let style = match style.map(str::trim).filter(|s| !s.is_empty()) {
        Some("highlight") => "highlight",
        Some("underline") => "underline",
        Some("note") => "note",
        Some(other) => {
            return Err(AnchorError::new(
                "invalid_annotation",
                format!("style 必须是 highlight、underline 或 note，收到 {other}"),
            ))
        }
        None => match explicit_kind {
            Some("note") => "note",
            Some("highlight") | None => "highlight",
            Some(other) => {
                return Err(AnchorError::new(
                    "invalid_annotation",
                    format!("kind 必须是 highlight 或 note，收到 {other}"),
                ))
            }
        },
    };
    // `kind` is the legacy column (highlight/note) while `style` carries the
    // v0.6 annotation look. When callers send both, they must agree:
    // note style maps to kind=note, highlight/underline map to kind=highlight.
    if let Some(kind_raw) = explicit_kind {
        let expected_kind = if style == "note" { "note" } else { "highlight" };
        if kind_raw != expected_kind {
            return Err(AnchorError::new(
                "invalid_annotation",
                format!("kind 与 style 不一致：style={style} 需要 kind={expected_kind}"),
            ));
        }
    }
    let kind = if style == "note" { "note" } else { "highlight" };
    let note_trimmed = note.map(str::trim).filter(|s| !s.is_empty());
    if let Some(text) = note_trimmed {
        if text.chars().count() > 2000 {
            return Err(AnchorError::new("invalid_annotation", "note 不能超过 2000 个字符"));
        }
    }
    if style == "note" && note_trimmed.is_none() {
        return Err(AnchorError::new("invalid_annotation", "note 标注需要填写笔记内容"));
    }
    save_record(conn, document_id, anchor, kind, note_trimmed, guess_text, style)
}

/// Update only the note text of an existing annotation (`None` / blank clears
/// the note; note-style rows require non-empty text). Returns the fresh row.
pub fn update_annotation_note(conn: &Connection, id: &str, note: Option<&str>) -> AnchorResult<AnchorRecord> {
    let existing = get_anchor(conn, id)?.ok_or_else(|| AnchorError::new("not_found", "annotation not found"))?;
    let note_trimmed = note.map(str::trim).filter(|s| !s.is_empty());
    if let Some(text) = note_trimmed {
        if text.chars().count() > 2000 {
            return Err(AnchorError::new("invalid_annotation", "note 不能超过 2000 个字符"));
        }
    }
    if existing.annotation_style == "note" && note_trimmed.is_none() {
        return Err(AnchorError::new("invalid_annotation", "note 标注的笔记内容不能为空"));
    }
    conn.execute(
        "UPDATE highlights SET note = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?2",
        params![note_trimmed, id],
    )
    .map_err(|e| err("db", "update annotation note", e))?;
    get_anchor(conn, id)?.ok_or_else(|| AnchorError::new("not_found", "annotation not found"))
}

pub fn get_anchor(conn: &Connection, id: &str) -> AnchorResult<Option<AnchorRecord>> {
    let sql = format!("SELECT {} FROM highlights WHERE id = ?1", record_columns());
    conn.query_row(&sql, params![id], map_record)
        .optional()
        .map_err(|e| err("db", "query anchor", e))
}

pub fn list_anchors(conn: &Connection, document_id: &str) -> AnchorResult<Vec<AnchorRecord>> {
    let sql = format!(
        "SELECT {} FROM highlights WHERE document_id = ?1 ORDER BY created_at, id",
        record_columns()
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| err("db", "prepare anchors", e))?;
    let rows = stmt
        .query_map(params![document_id], map_record)
        .map_err(|e| err("db", "query anchors", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| err("db", "read anchor", e))?);
    }
    Ok(out)
}

pub fn delete_anchor(conn: &Connection, id: &str) -> AnchorResult<bool> {
    let n = conn
        .execute("DELETE FROM highlights WHERE id = ?1", params![id])
        .map_err(|e| err("db", "delete anchor", e))?;
    Ok(n > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);
    fn conn() -> Connection {
        let root: PathBuf = std::env::temp_dir().join(format!(
            "research-reader-p1-04-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&root).unwrap();
        let conn = db::open_and_migrate(&root.join(db::DB_FILENAME), &root.join("backups")).unwrap().0;
        conn.execute_batch(
            "INSERT INTO documents (id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin)
             VALUES ('doc_anchor','Anchor','a.pdf','pdfs/a.pdf','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,'ok','pdf');",
        ).unwrap();
        conn
    }
    fn anchor(quote: &str, lines: &[&str], rects: &[(&str, f64, f64, f64, f64, i64)]) -> Value {
        let text_items: Vec<Value> = vec![json!({"item_index":0,"char_start":0,"char_end":quote.chars().count(),"text":quote})];
        json!({
            "schema_version":"anchor.v1","document_id":"doc_anchor",
            "document_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "pdfjs_version":"6.5.438","extractor_version":"text-layer-v1","anchor_generator_version":"anchor-v1",
            "page_index":1,"quote":quote,"quote_hash":db::sha256_hex(quote.as_bytes()),
            "segments":[{
                "page_index":1,"base_viewport":{"width":595.28,"height":841.89,"rotation":0,"scale":1.0},
                "start":{"item_index":0,"char_offset":0,"line_index":0},
                "end":{"item_index":0,"char_offset":quote.chars().count(),"line_index":lines.len()-1},
                "text_items":text_items,
                "lines":lines.iter().enumerate().map(|(i,t)| json!({"line_index":i,"text":t,"start":{"item_index":0,"char_offset":0},"end":{"item_index":0,"char_offset":t.len()},"rect_indexes":[i],"rect_source":"range_client_rect"})).collect::<Vec<_>>(),
                "rects":rects.iter().enumerate().map(|(i,(s,x,y,w,h,l))| json!({"x":x,"y":y,"w":w,"h":h,"line_index":l,"source":s})).collect::<Vec<_>>()
            }]
        })
    }
    fn good_anchor() -> Value {
        anchor("hello\nworld", &["hello", "world"], &[("range_client_rect",0.1,0.1,0.2,0.02,0),("range_client_rect",0.1,0.14,0.2,0.02,1)])
    }
    #[test]
    fn save_and_list_roundtrip() {
        let mut c = conn();
        let a = good_anchor();
        let r = save_anchor(&mut c, "doc_anchor", &a, Some("highlight"), Some("note"), None).unwrap();
        assert_eq!(r.quote, "hello\nworld");
        assert_eq!(r.anchor_json["schema_version"], "anchor.v1");
        assert_eq!(list_anchors(&c, "doc_anchor").unwrap().len(), 1);
        assert!(delete_anchor(&c, &r.id).unwrap());
        assert!(list_anchors(&c, "doc_anchor").unwrap().is_empty());
    }
    #[test]
    fn annotation_styles_roundtrip_and_update_note() {
        let mut c = conn();
        let a = good_anchor();
        let underline = save_annotation(&mut c, "doc_anchor", &a, None, Some("  "), None, Some("underline")).unwrap();
        assert_eq!(underline.kind, "highlight");
        assert_eq!(underline.annotation_style, "underline");
        assert_eq!(underline.note, None);

        let note = save_annotation(&mut c, "doc_anchor", &a, Some("note"), Some("  我的笔记  "), None, None).unwrap();
        assert_eq!(note.kind, "note");
        assert_eq!(note.annotation_style, "note");
        assert_eq!(note.note.as_deref(), Some("我的笔记"));

        // note style requires note text and highlight kind cannot claim note style
        assert!(save_annotation(&mut c, "doc_anchor", &a, Some("note"), None, None, None).is_err());
        assert!(save_annotation(&mut c, "doc_anchor", &a, Some("highlight"), Some("x"), None, Some("note")).is_err());
        assert!(save_annotation(&mut c, "doc_anchor", &a, None, None, None, Some("strike")).is_err());

        let updated = update_annotation_note(&c, &underline.id, Some("新笔记")).unwrap();
        assert_eq!(updated.note.as_deref(), Some("新笔记"));
        assert_eq!(updated.annotation_style, "underline");
        assert!(update_annotation_note(&c, &note.id, None).is_err());
        let cleared = update_annotation_note(&c, &underline.id, None).unwrap();
        assert_eq!(cleared.note, None);
        // legacy save_anchor still works and defaults its style from kind
        let legacy = save_anchor(&mut c, "doc_anchor", &a, Some("note"), Some("旧笔记"), None).unwrap();
        assert_eq!(legacy.annotation_style, "note");
        assert_eq!(legacy.kind, "note");
    }
    #[test]
    fn rejects_forbidden_sources_and_bad_hashes() {
        let mut c = conn();
        let mut a = good_anchor();
        a["segments"][0]["rects"][0]["source"] = json!("text_item_geometry");
        assert!(save_anchor(&mut c, "doc_anchor", &a, None, None, None).is_err());
        let mut b = good_anchor();
        b["quote_hash"] = json!("deadbeef");
        assert!(save_anchor(&mut c, "doc_anchor", &b, None, None, None).is_err());
        let mut d = good_anchor();
        d["segments"][0]["lines"][0]["rect_source"] = json!("text_item_geometry");
        assert!(save_anchor(&mut c, "doc_anchor", &d, None, None, None).is_err());
    }
    #[test]
    fn rejects_line_join_mismatch_and_cross_page() {
        let mut c = conn();
        let mut a = good_anchor();
        a["segments"][0]["lines"][0]["text"] = json!("different");
        assert!(save_anchor(&mut c, "doc_anchor", &a, None, None, None).is_err());
        let mut b = good_anchor();
        b["segments"][0]["page_index"] = json!(2);
        assert!(save_anchor(&mut c, "doc_anchor", &b, None, None, None).is_err());
        let mut d = good_anchor();
        let extra = d["segments"][0].clone();
        d["segments"].as_array_mut().unwrap().push(extra);
        assert!(save_anchor(&mut c, "doc_anchor", &d, None, None, None).is_err());
    }
}
