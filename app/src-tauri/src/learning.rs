//! v0.6 learning & library organization (Phase 8).
//!
//! This module owns the backend logic for:
//! - library folders and document organization (folder, rename, title source)
//! - the word book (upsert by normalized term)
//! - the sentence book (structure notes + reusable expressions with AI tags)
//! - translation marks (highlight / underline / note over a translated block)
//!
//! All validation messages are user-visible Chinese strings; Tauri commands in
//! `lib.rs` are thin wrappers around these functions.

use crate::db;
use crate::import::{self, DocumentSummary};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_FOLDER_NAME_CHARS: usize = 40;
pub const MAX_DOCUMENT_TITLE_CHARS: usize = 300;
pub const MAX_WORD_TERM_CHARS: usize = 120;
pub const MAX_WORD_MEANING_CHARS: usize = 400;
pub const MAX_WORD_EXAMPLE_CHARS: usize = 2000;
pub const MAX_SENTENCE_TEXT_CHARS: usize = 2000;
pub const MAX_SENTENCE_NOTE_CHARS: usize = 2000;
pub const MAX_SENTENCE_LABEL_CHARS: usize = 60;
pub const MAX_SENTENCE_TAGS: usize = 5;
pub const MAX_SENTENCE_TAG_CHARS: usize = 20;
pub const MAX_TRANSLATION_NOTE_CHARS: usize = 2000;
pub const MAX_TRANSLATION_QUOTE_CHARS: usize = 8000;

static ID_SEQ: AtomicU64 = AtomicU64::new(0);

fn new_id(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = ID_SEQ.fetch_add(1, Ordering::SeqCst);
    let seed = format!("v06|{prefix}|{nanos}|{}|{seq}", std::process::id());
    format!("{prefix}_{}", &db::sha256_hex(seed.as_bytes())[..24])
}

fn char_len(text: &str) -> usize {
    text.chars().count()
}

fn clean_opt(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn collapse_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn db_err(context: &str, e: impl std::fmt::Display) -> String {
    format!("{context}失败，请稍后重试：{e}")
}

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderRecord {
    pub id: String,
    pub name: String,
    pub document_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderDeleteResult {
    pub deleted: bool,
    pub moved_documents: i64,
}

fn validate_folder_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    let n = char_len(name);
    if n == 0 {
        return Err("文件夹名称不能为空。".to_string());
    }
    if n > MAX_FOLDER_NAME_CHARS {
        return Err(format!(
            "文件夹名称不能超过 {MAX_FOLDER_NAME_CHARS} 个字符。"
        ));
    }
    if name.chars().any(|c| c.is_control()) {
        return Err("文件夹名称不能包含换行或控制字符。".to_string());
    }
    Ok(name.to_string())
}

fn folder_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<FolderRecord> {
    Ok(FolderRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        document_count: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

const FOLDER_SELECT: &str = "SELECT f.id, f.name, \
    (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id), \
    f.created_at, f.updated_at FROM folders f";

pub fn get_folder(conn: &Connection, id: &str) -> Result<Option<FolderRecord>, String> {
    let sql = format!("{FOLDER_SELECT} WHERE f.id = ?1");
    conn.query_row(&sql, params![id], folder_from_row)
        .optional()
        .map_err(|e| db_err("读取文件夹", e))
}

pub fn list_folders(conn: &Connection) -> Result<Vec<FolderRecord>, String> {
    let sql = format!("{FOLDER_SELECT} ORDER BY f.created_at, f.rowid");
    let mut stmt = conn.prepare(&sql).map_err(|e| db_err("准备文件夹列表", e))?;
    let rows = stmt
        .query_map([], folder_from_row)
        .map_err(|e| db_err("查询文件夹列表", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| db_err("读取文件夹", e))?);
    }
    Ok(out)
}

fn folder_name_taken(conn: &Connection, name: &str, except_id: Option<&str>) -> Result<bool, String> {
    let sql = "SELECT id FROM folders WHERE name = ?1 COLLATE NOCASE";
    let mut stmt = conn.prepare(sql).map_err(|e| db_err("查询文件夹重名", e))?;
    let rows = stmt
        .query_map(params![name], |r| r.get::<_, String>(0))
        .map_err(|e| db_err("查询文件夹重名", e))?;
    for row in rows {
        let id = row.map_err(|e| db_err("读取文件夹", e))?;
        if except_id != Some(id.as_str()) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn create_folder(conn: &Connection, name: &str) -> Result<FolderRecord, String> {
    let name = validate_folder_name(name)?;
    if folder_name_taken(conn, &name, None)? {
        return Err(format!("已存在同名文件夹「{name}」，请换一个名称。"));
    }
    let id = new_id("fd");
    conn.execute(
        "INSERT INTO folders (id, name) VALUES (?1, ?2)",
        params![id, name],
    )
    .map_err(|e| db_err("创建文件夹", e))?;
    get_folder(conn, &id)?.ok_or_else(|| "创建文件夹后未能读取记录，请重试。".to_string())
}

pub fn rename_folder(conn: &Connection, id: &str, name: &str) -> Result<FolderRecord, String> {
    let name = validate_folder_name(name)?;
    if get_folder(conn, id)?.is_none() {
        return Err("文件夹不存在或已被删除。".to_string());
    }
    if folder_name_taken(conn, &name, Some(id))? {
        return Err(format!("已存在同名文件夹「{name}」，请换一个名称。"));
    }
    conn.execute(
        "UPDATE folders SET name = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?2",
        params![name, id],
    )
    .map_err(|e| db_err("重命名文件夹", e))?;
    get_folder(conn, id)?.ok_or_else(|| "文件夹不存在或已被删除。".to_string())
}

pub fn delete_folder(conn: &Connection, id: &str) -> Result<FolderDeleteResult, String> {
    let tx = conn.unchecked_transaction().map_err(|e| db_err("开始删除文件夹", e))?;
    let existing: Option<String> = tx
        .query_row("SELECT id FROM folders WHERE id = ?1", params![id], |r| r.get(0))
        .optional()
        .map_err(|e| db_err("查询文件夹", e))?;
    if existing.is_none() {
        return Ok(FolderDeleteResult {
            deleted: false,
            moved_documents: 0,
        });
    }
    let moved: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM documents WHERE folder_id = ?1",
            params![id],
            |r| r.get(0),
        )
        .map_err(|e| db_err("统计文件夹内文档", e))?;
    tx.execute(
        "UPDATE documents SET folder_id = NULL WHERE folder_id = ?1",
        params![id],
    )
    .map_err(|e| db_err("移出文件夹内文档", e))?;
    tx.execute("DELETE FROM folders WHERE id = ?1", params![id])
        .map_err(|e| db_err("删除文件夹", e))?;
    tx.commit().map_err(|e| db_err("提交删除文件夹", e))?;
    Ok(FolderDeleteResult {
        deleted: true,
        moved_documents: moved,
    })
}

// ---------------------------------------------------------------------------
// Document organization: rename / title provenance / move
// ---------------------------------------------------------------------------

fn document_title(title: &str) -> Result<String, String> {
    let title = collapse_ws(title);
    let n = char_len(&title);
    if n == 0 {
        return Err("文档标题不能为空。".to_string());
    }
    if n > MAX_DOCUMENT_TITLE_CHARS {
        return Err(format!(
            "文档标题不能超过 {MAX_DOCUMENT_TITLE_CHARS} 个字符。"
        ));
    }
    Ok(title)
}

/// Rename a document. `title_source` defaults to "user"; "auto" is the
/// first-page title extracted by the UI. A manual ("user") title is never
/// overwritten by an automatic one.
pub fn rename_document(
    conn: &Connection,
    document_id: &str,
    title: &str,
    title_source: Option<&str>,
) -> Result<DocumentSummary, String> {
    let existing = import::get_document(conn, document_id)
        .map_err(|_| "文档不存在或已被删除。".to_string())?;
    let title = document_title(title)?;
    let source = match clean_opt(title_source).as_deref() {
        None | Some("user") => "user",
        Some("auto") => "auto",
        Some(other) => {
            return Err(format!(
                "titleSource 只能是 user 或 auto，收到 {other}。"
            ))
        }
    };
    if source == "auto" && existing.title_source == "user" {
        return Ok(existing);
    }
    conn.execute(
        "UPDATE documents SET title = ?1, title_source = ?2 WHERE id = ?3",
        params![title, source, document_id],
    )
    .map_err(|e| db_err("更新文档标题", e))?;
    import::get_document(conn, document_id).map_err(|_| "文档不存在或已被删除。".to_string())
}

/// Move a document into a folder (`None` = uncategorized / 未分类).
pub fn move_document(
    conn: &Connection,
    document_id: &str,
    folder_id: Option<&str>,
) -> Result<DocumentSummary, String> {
    if import::get_document(conn, document_id).is_err() {
        return Err("文档不存在或已被删除。".to_string());
    }
    let folder = clean_opt(folder_id);
    if let Some(fid) = &folder {
        if get_folder(conn, fid)?.is_none() {
            return Err("目标文件夹不存在或已被删除。".to_string());
        }
    }
    conn.execute(
        "UPDATE documents SET folder_id = ?1 WHERE id = ?2",
        params![folder, document_id],
    )
    .map_err(|e| db_err("移动文档", e))?;
    if let Some(fid) = &folder {
        let _ = conn.execute(
            "UPDATE folders SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1",
            params![fid],
        );
    }
    import::get_document(conn, document_id).map_err(|_| "文档不存在或已被删除。".to_string())
}

// ---------------------------------------------------------------------------
// Shared context resolution for word / sentence book entries
// ---------------------------------------------------------------------------

fn resolve_context(
    conn: &Connection,
    document_id: Option<&str>,
    source_title: Option<&str>,
    page_index: Option<i64>,
) -> Result<(Option<String>, String, Option<i64>), String> {
    let doc_id = clean_opt(document_id);
    let mut title = clean_opt(source_title).unwrap_or_default();
    if let Some(doc) = &doc_id {
        let doc_title: Option<String> = conn
            .query_row("SELECT title FROM documents WHERE id = ?1", params![doc], |r| r.get(0))
            .optional()
            .map_err(|e| db_err("查询文档", e))?;
        let Some(doc_title) = doc_title else {
            return Err("文档不存在或已被删除，无法保存学习记录。".to_string());
        };
        if title.is_empty() {
            title = doc_title;
        }
    }
    if char_len(&title) > MAX_DOCUMENT_TITLE_CHARS {
        title = title.chars().take(MAX_DOCUMENT_TITLE_CHARS).collect();
    }
    if let Some(page) = page_index {
        if page < 0 {
            return Err("pageIndex 不能为负数。".to_string());
        }
    }
    Ok((doc_id, title, page_index))
}

// ---------------------------------------------------------------------------
// Word book
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WordBookEntry {
    pub id: String,
    pub term: String,
    pub meaning: String,
    pub example_text: String,
    pub document_id: Option<String>,
    pub source_title: String,
    pub page_index: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct WordDraft {
    pub term: String,
    pub meaning: String,
    pub example_text: Option<String>,
    pub document_id: Option<String>,
    pub source_title: Option<String>,
    pub page_index: Option<i64>,
}

const WORD_COLUMNS: &str = "id, term, meaning, example_text, document_id, source_title, page_index, created_at, updated_at";

fn word_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<WordBookEntry> {
    Ok(WordBookEntry {
        id: row.get(0)?,
        term: row.get(1)?,
        meaning: row.get(2)?,
        example_text: row.get(3)?,
        document_id: row.get(4)?,
        source_title: row.get(5)?,
        page_index: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

pub fn word_term_key(term: &str) -> String {
    collapse_ws(term).to_lowercase()
}

pub fn get_word(conn: &Connection, id: &str) -> Result<Option<WordBookEntry>, String> {
    let sql = format!("SELECT {WORD_COLUMNS} FROM word_book_entries WHERE id = ?1");
    conn.query_row(&sql, params![id], word_from_row)
        .optional()
        .map_err(|e| db_err("读取词汇本", e))
}

pub fn list_word_book(conn: &Connection) -> Result<Vec<WordBookEntry>, String> {
    let sql = format!(
        "SELECT {WORD_COLUMNS} FROM word_book_entries ORDER BY updated_at DESC, rowid DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| db_err("准备词汇本列表", e))?;
    let rows = stmt
        .query_map([], word_from_row)
        .map_err(|e| db_err("查询词汇本列表", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| db_err("读取词汇本", e))?);
    }
    Ok(out)
}

/// Insert or update a word book entry. `term_key` (lowercased, whitespace
/// collapsed) is unique: saving the same term again edits the existing row in
/// place, preserving its id and created_at.
pub fn save_word(conn: &Connection, draft: &WordDraft) -> Result<WordBookEntry, String> {
    let term = collapse_ws(&draft.term);
    if term.is_empty() {
        return Err("单词或短语不能为空。".to_string());
    }
    if char_len(&term) > MAX_WORD_TERM_CHARS {
        return Err(format!(
            "单词或短语不能超过 {MAX_WORD_TERM_CHARS} 个字符。"
        ));
    }
    let meaning = draft.meaning.trim();
    if meaning.is_empty() {
        return Err("释义不能为空。".to_string());
    }
    if char_len(meaning) > MAX_WORD_MEANING_CHARS {
        return Err(format!(
            "释义不能超过 {MAX_WORD_MEANING_CHARS} 个字符。"
        ));
    }
    let example_text = draft.example_text.as_deref().unwrap_or("").trim().to_string();
    if char_len(&example_text) > MAX_WORD_EXAMPLE_CHARS {
        return Err(format!(
            "例句不能超过 {MAX_WORD_EXAMPLE_CHARS} 个字符。"
        ));
    }
    let (document_id, source_title, page_index) = resolve_context(
        conn,
        draft.document_id.as_deref(),
        draft.source_title.as_deref(),
        draft.page_index,
    )?;
    let term_key = word_term_key(&term);

    let tx = conn.unchecked_transaction().map_err(|e| db_err("开始保存单词", e))?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT id FROM word_book_entries WHERE term_key = ?1",
            params![term_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| db_err("查询词汇本", e))?;
    let id = match existing {
        Some(id) => {
            tx.execute(
                "UPDATE word_book_entries SET term = ?1, meaning = ?2, example_text = ?3, document_id = ?4, source_title = ?5, page_index = ?6, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?7",
                params![term, meaning, example_text, document_id, source_title, page_index, id],
            )
            .map_err(|e| db_err("更新词汇本", e))?;
            id
        }
        None => {
            let id = new_id("wb");
            tx.execute(
                "INSERT INTO word_book_entries (id, term, term_key, meaning, example_text, document_id, source_title, page_index) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![id, term, term_key, meaning, example_text, document_id, source_title, page_index],
            )
            .map_err(|e| db_err("写入词汇本", e))?;
            id
        }
    };
    tx.commit().map_err(|e| db_err("保存单词", e))?;
    get_word(conn, &id)?.ok_or_else(|| "保存单词后未能读取记录，请重试。".to_string())
}

pub fn delete_word(conn: &Connection, id: &str) -> Result<bool, String> {
    let n = conn
        .execute("DELETE FROM word_book_entries WHERE id = ?1", params![id])
        .map_err(|e| db_err("删除单词", e))?;
    Ok(n > 0)
}

// ---------------------------------------------------------------------------
// Sentence book
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SentenceBookEntry {
    pub id: String,
    pub entry_type: String,
    pub original_text: String,
    pub part_label: String,
    pub note: String,
    pub meaning: String,
    pub sentence_text: String,
    pub writing_label: String,
    pub tags: Vec<String>,
    pub document_id: Option<String>,
    pub source_title: String,
    pub page_index: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct SentenceDraft {
    pub entry_type: String,
    pub original_text: String,
    pub part_label: Option<String>,
    pub note: Option<String>,
    pub meaning: Option<String>,
    pub sentence_text: Option<String>,
    pub writing_label: Option<String>,
    pub tags: Vec<String>,
    pub document_id: Option<String>,
    pub source_title: Option<String>,
    pub page_index: Option<i64>,
}

const SENTENCE_COLUMNS: &str = "id, entry_type, original_text, part_label, note, meaning, sentence_text, writing_label, tags_json, document_id, source_title, page_index, created_at, updated_at";

fn parse_tags(tags_json: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(tags_json).unwrap_or_default()
}

fn sentence_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SentenceBookEntry> {
    let tags_json: String = row.get(8)?;
    Ok(SentenceBookEntry {
        id: row.get(0)?,
        entry_type: row.get(1)?,
        original_text: row.get(2)?,
        part_label: row.get(3)?,
        note: row.get(4)?,
        meaning: row.get(5)?,
        sentence_text: row.get(6)?,
        writing_label: row.get(7)?,
        tags: parse_tags(&tags_json),
        document_id: row.get(9)?,
        source_title: row.get(10)?,
        page_index: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

/// Trim, reject over-long tags, drop blanks, dedupe case-insensitively and cap
/// at 5. An empty result is valid (tags are optional).
pub fn normalize_sentence_tags(tags: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in tags {
        let tag = raw.trim();
        if tag.is_empty() {
            continue;
        }
        if char_len(tag) > MAX_SENTENCE_TAG_CHARS {
            return Err(format!(
                "标签「{}」过长，单个标签不能超过 {MAX_SENTENCE_TAG_CHARS} 个字符。",
                tag.chars().take(30).collect::<String>()
            ));
        }
        if seen.insert(tag.to_lowercase()) {
            out.push(tag.to_string());
        }
    }
    if out.len() > MAX_SENTENCE_TAGS {
        return Err(format!("标签最多保存 {MAX_SENTENCE_TAGS} 个。"));
    }
    Ok(out)
}

pub fn get_sentence(conn: &Connection, id: &str) -> Result<Option<SentenceBookEntry>, String> {
    let sql = format!("SELECT {SENTENCE_COLUMNS} FROM sentence_book_entries WHERE id = ?1");
    conn.query_row(&sql, params![id], sentence_from_row)
        .optional()
        .map_err(|e| db_err("读取句式本", e))
}

pub fn list_sentence_book(conn: &Connection) -> Result<Vec<SentenceBookEntry>, String> {
    let sql = format!(
        "SELECT {SENTENCE_COLUMNS} FROM sentence_book_entries ORDER BY updated_at DESC, rowid DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| db_err("准备句式本列表", e))?;
    let rows = stmt
        .query_map([], sentence_from_row)
        .map_err(|e| db_err("查询句式本列表", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| db_err("读取句式本", e))?);
    }
    Ok(out)
}

fn optional_sentence_field(value: Option<&str>, max_chars: usize, name: &str) -> Result<String, String> {
    let text = value.unwrap_or("").trim().to_string();
    if char_len(&text) > max_chars {
        return Err(format!("{name}不能超过 {max_chars} 个字符。"));
    }
    Ok(text)
}

pub fn save_sentence(conn: &Connection, draft: &SentenceDraft) -> Result<SentenceBookEntry, String> {
    let entry_type = draft.entry_type.trim();
    if !matches!(entry_type, "structure" | "expression") {
        return Err("entryType 必须是 structure（句式拆解）或 expression（表达积累）。".to_string());
    }
    let original_text = draft.original_text.trim().to_string();
    let n = char_len(&original_text);
    if n == 0 {
        return Err("原句不能为空。".to_string());
    }
    if n > MAX_SENTENCE_TEXT_CHARS {
        return Err(format!(
            "原句不能超过 {MAX_SENTENCE_TEXT_CHARS} 个字符。"
        ));
    }
    let part_label = optional_sentence_field(draft.part_label.as_deref(), MAX_SENTENCE_LABEL_CHARS, "成分标签")?;
    let writing_label = optional_sentence_field(draft.writing_label.as_deref(), MAX_SENTENCE_LABEL_CHARS, "写作标签")?;
    let note = optional_sentence_field(draft.note.as_deref(), MAX_SENTENCE_NOTE_CHARS, "笔记")?;
    let meaning = optional_sentence_field(draft.meaning.as_deref(), MAX_SENTENCE_NOTE_CHARS, "释义")?;
    let sentence_text = optional_sentence_field(draft.sentence_text.as_deref(), MAX_SENTENCE_TEXT_CHARS, "表达句式")?;
    let tags = normalize_sentence_tags(&draft.tags)?;
    let tags_json = serde_json::to_string(&tags).map_err(|e| db_err("序列化标签", e))?;
    let (document_id, source_title, page_index) = resolve_context(
        conn,
        draft.document_id.as_deref(),
        draft.source_title.as_deref(),
        draft.page_index,
    )?;
    let id = new_id("sb");
    conn.execute(
        "INSERT INTO sentence_book_entries (id, entry_type, original_text, part_label, note, meaning, sentence_text, writing_label, tags_json, document_id, source_title, page_index) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![id, entry_type, original_text, part_label, note, meaning, sentence_text, writing_label, tags_json, document_id, source_title, page_index],
    )
    .map_err(|e| db_err("写入句式本", e))?;
    get_sentence(conn, &id)?.ok_or_else(|| "保存句式后未能读取记录，请重试。".to_string())
}

pub fn delete_sentence(conn: &Connection, id: &str) -> Result<bool, String> {
    let n = conn
        .execute("DELETE FROM sentence_book_entries WHERE id = ?1", params![id])
        .map_err(|e| db_err("删除句式", e))?;
    Ok(n > 0)
}

// ---------------------------------------------------------------------------
// Translation marks
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranslationMark {
    pub id: String,
    pub document_id: String,
    pub block_id: String,
    pub page_index: i64,
    pub quote: String,
    pub start_offset: i64,
    pub end_offset: i64,
    pub kind: String,
    pub note: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct TranslationMarkDraft {
    pub document_id: String,
    pub block_id: String,
    pub page_index: i64,
    pub quote: String,
    pub start_offset: i64,
    pub end_offset: i64,
    pub kind: String,
    pub note: Option<String>,
}

const MARK_COLUMNS: &str = "id, document_id, block_id, page_index, quote, start_offset, end_offset, kind, note, created_at, updated_at";

fn mark_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TranslationMark> {
    Ok(TranslationMark {
        id: row.get(0)?,
        document_id: row.get(1)?,
        block_id: row.get(2)?,
        page_index: row.get(3)?,
        quote: row.get(4)?,
        start_offset: row.get(5)?,
        end_offset: row.get(6)?,
        kind: row.get(7)?,
        note: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

/// True when `quote` is exactly `text[start..end]` in Unicode scalar values
/// (chars), mirroring the validation rule for translation marks.
pub fn translation_range_matches(text: &str, start: i64, end: i64, quote: &str) -> bool {
    if start < 0 || end <= start {
        return false;
    }
    let (start, end) = (start as usize, end as usize);
    if end > text.chars().count() {
        return false;
    }
    text.chars().skip(start).take(end - start).collect::<String>() == quote
}

pub fn list_translation_marks(conn: &Connection, document_id: &str) -> Result<Vec<TranslationMark>, String> {
    let sql = format!(
        "SELECT {MARK_COLUMNS} FROM translation_marks WHERE document_id = ?1 ORDER BY created_at DESC, rowid DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| db_err("准备译文标注列表", e))?;
    let rows = stmt
        .query_map(params![document_id], mark_from_row)
        .map_err(|e| db_err("查询译文标注列表", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| db_err("读取译文标注", e))?);
    }
    Ok(out)
}

pub fn save_translation_mark(
    conn: &Connection,
    draft: &TranslationMarkDraft,
) -> Result<TranslationMark, String> {
    let document_id = draft.document_id.trim();
    let block_id = draft.block_id.trim();
    if document_id.is_empty() || block_id.is_empty() {
        return Err("缺少文档或段落信息，无法保存译文标注。".to_string());
    }
    let kind = draft.kind.trim();
    if !matches!(kind, "highlight" | "underline" | "note") {
        return Err("译文标注类型必须是 highlight、underline 或 note。".to_string());
    }
    let note = draft.note.as_deref().unwrap_or("").trim().to_string();
    if char_len(&note) > MAX_TRANSLATION_NOTE_CHARS {
        return Err(format!(
            "笔记不能超过 {MAX_TRANSLATION_NOTE_CHARS} 个字符。"
        ));
    }
    if kind == "note" && note.is_empty() {
        return Err("note 标注需要填写笔记内容。".to_string());
    }
    if let Some(page) = page_index_check(draft.page_index) {
        return Err(page);
    }
    if draft.start_offset < 0 {
        return Err("标注起点不能为负数。".to_string());
    }
    if draft.end_offset <= draft.start_offset {
        return Err("标注范围无效：结束位置必须大于开始位置。".to_string());
    }
    let quote = draft.quote.as_str();
    if char_len(quote) == 0 {
        return Err("标注原文不能为空。".to_string());
    }
    if char_len(quote) > MAX_TRANSLATION_QUOTE_CHARS {
        return Err(format!(
            "标注原文不能超过 {MAX_TRANSLATION_QUOTE_CHARS} 个字符。"
        ));
    }
    if char_len(quote) as i64 != draft.end_offset - draft.start_offset {
        return Err("标注范围与选中文本长度不一致，请重新选择后再试。".to_string());
    }

    let doc_exists: Option<String> = conn
        .query_row("SELECT id FROM documents WHERE id = ?1", params![document_id], |r| r.get(0))
        .optional()
        .map_err(|e| db_err("查询文档", e))?;
    if doc_exists.is_none() {
        return Err("文档不存在或已被删除。".to_string());
    }
    let block: Option<(String, i64)> = conn
        .query_row(
            "SELECT document_id, page_index FROM document_blocks WHERE id = ?1",
            params![block_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| db_err("查询段落", e))?;
    let Some((block_document_id, block_page_index)) = block else {
        return Err("段落不存在或已被删除。".to_string());
    };
    if block_document_id != document_id {
        return Err("段落不属于该文档，无法保存译文标注。".to_string());
    }
    if block_page_index != draft.page_index {
        return Err("页码与段落所在页不一致，请刷新后重试。".to_string());
    }

    let mut stmt = conn
        .prepare(
            "SELECT translation_text FROM translations WHERE document_id = ?1 AND block_id = ?2 AND status = 'ok'",
        )
        .map_err(|e| db_err("查询译文", e))?;
    let texts: Vec<String> = stmt
        .query_map(params![document_id, block_id], |r| r.get::<_, String>(0))
        .map_err(|e| db_err("查询译文", e))?
        .filter_map(Result::ok)
        .collect();
    if texts.is_empty() {
        return Err("该段落还没有可用的译文，请先完成翻译后再标注。".to_string());
    }
    let matches = texts
        .iter()
        .any(|text| translation_range_matches(text, draft.start_offset, draft.end_offset, quote));
    if !matches {
        return Err("标注位置与当前译文不一致，请重新选择后再试。".to_string());
    }

    let id = new_id("tm");
    conn.execute(
        "INSERT INTO translation_marks (id, document_id, block_id, page_index, quote, start_offset, end_offset, kind, note) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![id, document_id, block_id, draft.page_index, quote, draft.start_offset, draft.end_offset, kind, note],
    )
    .map_err(|e| db_err("写入译文标注", e))?;
    get_translation_mark(conn, &id)?.ok_or_else(|| "保存译文标注后未能读取记录，请重试。".to_string())
}

fn page_index_check(page: i64) -> Option<String> {
    if page < 1 {
        Some("pageIndex 必须是从 1 开始的页码。".to_string())
    } else {
        None
    }
}

pub fn get_translation_mark(conn: &Connection, id: &str) -> Result<Option<TranslationMark>, String> {
    let sql = format!("SELECT {MARK_COLUMNS} FROM translation_marks WHERE id = ?1");
    conn.query_row(&sql, params![id], mark_from_row)
        .optional()
        .map_err(|e| db_err("读取译文标注", e))
}

pub fn delete_translation_mark(conn: &Connection, id: &str) -> Result<bool, String> {
    let n = conn
        .execute("DELETE FROM translation_marks WHERE id = ?1", params![id])
        .map_err(|e| db_err("删除译文标注", e))?;
    Ok(n > 0)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    fn temp_root(tag: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "research-reader-v06-learning-{tag}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn migrated(tag: &str) -> (Connection, PathBuf) {
        let root = temp_root(tag);
        let (conn, _) = db::open_and_migrate(&root.join(db::DB_FILENAME), &root.join("backups")).unwrap();
        (conn, root)
    }

    fn seed_document(conn: &Connection, id: &str, title: &str) {
        let sha = db::sha256_hex(id.as_bytes());
        conn.execute(
            "INSERT INTO documents (id, title, source_filename, stored_path, sha256, page_count, text_layer_status, metadata_origin) VALUES (?1, ?2, 'paper.pdf', ?3, ?4, 2, 'ok', 'pdf')",
            params![id, title, format!("pdfs/{sha}.pdf"), sha],
        )
        .unwrap();
    }

    fn seed_block(conn: &Connection, doc: &str, block: &str, page: i64, text: &str) {
        let text_hash = db::sha256_hex(text.as_bytes());
        conn.execute(
            "INSERT INTO document_blocks (id, document_id, page_index, order_index, text, text_hash, kind) VALUES (?1, ?2, ?3, 0, ?4, ?5, 'body')",
            params![block, doc, page, text, text_hash],
        )
        .unwrap();
    }

    #[allow(clippy::too_many_arguments)]
    fn seed_translation(conn: &Connection, id: &str, doc: &str, block: &str, text: &str, status: &str) {
        let source_hash = db::sha256_hex(b"source");
        conn.execute(
            "INSERT INTO translations (id, document_id, block_id, target_language, source_hash, source_extractor_version, translation_text, provider_id, model, prompt_version, status) VALUES (?1, ?2, ?3, 'zh-CN', ?4, 'block-extractor.v1', ?5, 'p1', 'm1', 'translation.prompt.v1', ?6)",
            params![id, doc, block, source_hash, text, status],
        )
        .unwrap();
    }

    #[test]
    fn folders_validate_dedupe_move_and_delete() {
        let (conn, root) = migrated("folders");
        seed_document(&conn, "doc_f1", "论文一");
        seed_document(&conn, "doc_f2", "论文二");

        let a = create_folder(&conn, "  论文  ").unwrap();
        assert_eq!(a.name, "论文");
        assert_eq!(a.document_count, 0);
        assert!(create_folder(&conn, " 论文 ").unwrap_err().contains("同名"));
        let b = create_folder(&conn, "综述").unwrap();
        assert!(create_folder(&conn, "   ").is_err());
        assert!(create_folder(&conn, &"长".repeat(41)).is_err());
        assert_eq!(list_folders(&conn).unwrap().len(), 2);

        let moved = move_document(&conn, "doc_f1", Some(&a.id)).unwrap();
        assert_eq!(moved.folder_id.as_deref(), Some(a.id.as_str()));
        assert_eq!(moved.title_source, "filename");
        assert_eq!(moved.title.as_str(), "论文一");
        assert_eq!(get_folder(&conn, &a.id).unwrap().unwrap().document_count, 1);
        assert!(move_document(&conn, "doc_f1", Some("fd_missing")).is_err());
        assert!(move_document(&conn, "doc_missing", Some(&a.id)).is_err());

        let renamed = rename_folder(&conn, &a.id, "综述与论文").unwrap();
        assert_eq!(renamed.name, "综述与论文");
        assert!(rename_folder(&conn, &a.id, "综述").unwrap_err().contains("同名"));
        assert!(rename_folder(&conn, "fd_missing", "x").is_err());

        let gone = delete_folder(&conn, &a.id).unwrap();
        assert!(gone.deleted);
        assert_eq!(gone.moved_documents, 1);
        let docs = import::list_documents(&conn).unwrap();
        let d1 = docs.iter().find(|d| d.id == "doc_f1").unwrap();
        assert_eq!(d1.folder_id, None);
        let again = delete_folder(&conn, &a.id).unwrap();
        assert!(!again.deleted);
        assert_eq!(again.moved_documents, 0);

        // folder counts reflect the remaining folder
        move_document(&conn, "doc_f2", Some(&b.id)).unwrap();
        assert_eq!(get_folder(&conn, &b.id).unwrap().unwrap().document_count, 1);

        drop(conn);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rename_document_respects_title_source_rules() {
        let (conn, root) = migrated("rename");
        seed_document(&conn, "doc_r1", "Filename Title");

        let manual = rename_document(&conn, "doc_r1", "  用户标题  ", None).unwrap();
        assert_eq!(manual.title, "用户标题");
        assert_eq!(manual.title_source, "user");

        // auto never overwrites a manual title
        let kept = rename_document(&conn, "doc_r1", "自动标题", Some("auto")).unwrap();
        assert_eq!(kept.title, "用户标题");
        assert_eq!(kept.title_source, "user");

        // user can overwrite auto; auto can overwrite filename
        seed_document(&conn, "doc_r2", "File Two");
        let auto = rename_document(&conn, "doc_r2", "第一页标题", Some("auto")).unwrap();
        assert_eq!(auto.title, "第一页标题");
        assert_eq!(auto.title_source, "auto");
        let auto2 = rename_document(&conn, "doc_r2", "更准确的第一页标题", Some("auto")).unwrap();
        assert_eq!(auto2.title, "更准确的第一页标题");
        assert_eq!(auto2.title_source, "auto");
        let user = rename_document(&conn, "doc_r2", "我的标题", Some("user")).unwrap();
        assert_eq!(user.title, "我的标题");
        assert_eq!(user.title_source, "user");

        assert!(rename_document(&conn, "doc_r1", "   ", None).is_err());
        assert!(rename_document(&conn, "doc_r1", &"长".repeat(301), None).is_err());
        assert!(rename_document(&conn, "doc_r1", "x", Some("filename")).is_err());
        assert!(rename_document(&conn, "doc_missing", "x", None).is_err());

        // existing list path exposes the new fields
        let docs = import::list_documents(&conn).unwrap();
        assert_eq!(docs.iter().find(|d| d.id == "doc_r2").unwrap().title_source, "user");

        drop(conn);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn word_book_upserts_by_normalized_term_and_keeps_context() {
        let (conn, root) = migrated("words");
        seed_document(&conn, "doc_w1", "文献标题");

        let first = save_word(
            &conn,
            &WordDraft {
                term: "  Immune   checkpoint ".to_string(),
                meaning: "免疫检查点".to_string(),
                example_text: Some("  Immune checkpoint blockade ... ".to_string()),
                document_id: Some("doc_w1".to_string()),
                source_title: None,
                page_index: Some(2),
            },
        )
        .unwrap();
        assert_eq!(first.term, "Immune checkpoint");
        assert_eq!(first.example_text, "Immune checkpoint blockade ...");
        assert_eq!(first.source_title, "文献标题");
        assert_eq!(first.document_id.as_deref(), Some("doc_w1"));
        assert_eq!(first.page_index, Some(2));

        let second = save_word(
            &conn,
            &WordDraft {
                term: "immune checkpoint".to_string(),
                meaning: "免疫检查点（新释义）".to_string(),
                example_text: None,
                document_id: None,
                source_title: Some("手动来源".to_string()),
                page_index: None,
            },
        )
        .unwrap();
        assert_eq!(second.id, first.id, "same term_key must update in place");
        assert_eq!(second.meaning, "免疫检查点（新释义）");
        assert_eq!(second.created_at, first.created_at);
        assert_eq!(second.source_title, "手动来源");
        assert_eq!(second.document_id, None);

        let third = save_word(
            &conn,
            &WordDraft {
                term: "IL-6".to_string(),
                meaning: "白细胞介素-6".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        let list = list_word_book(&conn).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, third.id, "newest updated entry comes first");

        assert!(save_word(&conn, &WordDraft { term: "  ".into(), meaning: "x".into(), ..Default::default() }).is_err());
        assert!(save_word(&conn, &WordDraft { term: "x".into(), meaning: " ".into(), ..Default::default() }).is_err());
        assert!(save_word(&conn, &WordDraft { term: "x".into(), meaning: "y".into(), document_id: Some("doc_missing".into()), ..Default::default() }).is_err());
        assert!(save_word(&conn, &WordDraft { term: "x".into(), meaning: "y".into(), example_text: Some("a".repeat(2001)), ..Default::default() }).is_err());

        assert!(delete_word(&conn, &third.id).unwrap());
        assert!(!delete_word(&conn, &third.id).unwrap());
        assert_eq!(list_word_book(&conn).unwrap().len(), 1);

        drop(conn);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn sentence_book_validates_type_tags_and_roundtrips() {
        let (conn, root) = migrated("sentences");
        seed_document(&conn, "doc_s1", "句式来源");

        let structure = save_sentence(
            &conn,
            &SentenceDraft {
                entry_type: "structure".to_string(),
                original_text: "  Although X, Y.  ".to_string(),
                part_label: Some(" 让步状语 ".to_string()),
                note: Some(" 先让步再转折 ".to_string()),
                meaning: Some("中文讲解".to_string()),
                tags: vec![" 对比转折 ".to_string(), "对比转折".to_string(), "  ".to_string()],
                document_id: Some("doc_s1".to_string()),
                source_title: None,
                page_index: Some(1),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(structure.entry_type, "structure");
        assert_eq!(structure.original_text, "Although X, Y.");
        assert_eq!(structure.part_label, "让步状语");
        assert_eq!(structure.note, "先让步再转折");
        assert_eq!(structure.tags, vec!["对比转折".to_string()]);
        assert_eq!(structure.source_title, "句式来源");

        let expression = save_sentence(
            &conn,
            &SentenceDraft {
                entry_type: "expression".to_string(),
                original_text: "These findings suggest that X.".to_string(),
                sentence_text: Some("These findings suggest that ...".to_string()),
                writing_label: Some("报告发现".to_string()),
                tags: vec!["报告结果".to_string(), "启示意义".to_string()],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(expression.entry_type, "expression");
        assert_eq!(expression.writing_label, "报告发现");
        assert_eq!(expression.tags, vec!["报告结果".to_string(), "启示意义".to_string()]);
        assert_eq!(expression.source_title, "");

        let list = list_sentence_book(&conn).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, expression.id, "newest entry comes first");

        // validation
        assert!(save_sentence(&conn, &SentenceDraft { entry_type: "other".into(), original_text: "x".into(), ..Default::default() }).is_err());
        assert!(save_sentence(&conn, &SentenceDraft { entry_type: "structure".into(), original_text: "   ".into(), ..Default::default() }).is_err());
        assert!(save_sentence(&conn, &SentenceDraft { entry_type: "structure".into(), original_text: "a".repeat(2001), ..Default::default() }).is_err());
        assert!(normalize_sentence_tags(&["a".repeat(21)]).is_err());
        assert!(normalize_sentence_tags(&["1".into(), "2".into(), "3".into(), "4".into(), "5".into(), "6".into()]).is_err());
        assert_eq!(
            normalize_sentence_tags(&["A".into(), "a".into(), " b ".into()]).unwrap(),
            vec!["A".to_string(), "b".to_string()]
        );
        assert_eq!(normalize_sentence_tags(&[]).unwrap(), Vec::<String>::new());

        assert!(delete_sentence(&conn, &structure.id).unwrap());
        assert!(!delete_sentence(&conn, &structure.id).unwrap());
        assert_eq!(list_sentence_book(&conn).unwrap().len(), 1);

        drop(conn);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn translation_marks_validate_offsets_kind_and_cascade() {
        let (conn, root) = migrated("marks");
        seed_document(&conn, "doc_t1", "译文来源");
        let block_text = "Physical activity is beneficial for health.";
        seed_block(&conn, "doc_t1", "blk_1", 1, block_text);
        let translation = "研究表明，运动有益健康。";
        seed_translation(&conn, "tr_learning_0001", "doc_t1", "blk_1", translation, "ok");
        // a second block without a translation row
        seed_block(&conn, "doc_t1", "blk_2", 2, "Another paragraph.");

        let draft = TranslationMarkDraft {
            document_id: "doc_t1".to_string(),
            block_id: "blk_1".to_string(),
            page_index: 1,
            quote: "运动有益".to_string(),
            start_offset: 5,
            end_offset: 9,
            kind: "underline".to_string(),
            note: None,
        };
        let mark = save_translation_mark(&conn, &draft).unwrap();
        assert_eq!(mark.quote, "运动有益");
        assert_eq!(mark.start_offset, 5);
        assert_eq!(mark.end_offset, 9);
        assert_eq!(mark.kind, "underline");
        assert_eq!(mark.note, "");

        // range mismatch / bad offsets / bad kind
        let mut bad = draft.clone();
        bad.quote = "研究".to_string();
        assert!(save_translation_mark(&conn, &bad).is_err());
        let mut bad_end = draft.clone();
        bad_end.quote = "运动有益健康".to_string();
        bad_end.end_offset = 10;
        assert!(save_translation_mark(&conn, &bad_end).is_err());
        let mut note_kind = draft.clone();
        note_kind.kind = "note".to_string();
        assert!(save_translation_mark(&conn, &note_kind).is_err());
        note_kind.note = Some(" 作者用“运动有益”概括结论 ".to_string());
        note_kind.quote = "运动有益健康".to_string();
        note_kind.end_offset = 11;
        let note_mark = save_translation_mark(&conn, &note_kind).unwrap();
        assert_eq!(note_mark.kind, "note");
        assert!(note_mark.note.contains("概括结论"));
        let mut bad_kind = draft.clone();
        bad_kind.kind = "wavy".to_string();
        assert!(save_translation_mark(&conn, &bad_kind).is_err());
        let mut bad_page = draft.clone();
        bad_page.page_index = 2;
        assert!(save_translation_mark(&conn, &bad_page).is_err());
        let mut no_translation = draft.clone();
        no_translation.block_id = "blk_2".to_string();
        no_translation.page_index = 2;
        assert!(save_translation_mark(&conn, &no_translation).is_err());
        let mut other_doc = draft.clone();
        other_doc.document_id = "doc_missing".to_string();
        assert!(save_translation_mark(&conn, &other_doc).is_err());

        // only the 'ok' translation is eligible
        conn.execute("UPDATE translations SET status='stale' WHERE id='tr_learning_0001'", []).unwrap();
        assert!(save_translation_mark(&conn, &draft).is_err());
        conn.execute("UPDATE translations SET status='ok' WHERE id='tr_learning_0001'", []).unwrap();

        let listed = list_translation_marks(&conn, "doc_t1").unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, note_mark.id, "newest mark first");

        // word/sentence context survives document deletion (SET NULL);
        // translation marks are cascaded with the document.
        let word = save_word(
            &conn,
            &WordDraft {
                term: "beneficial".to_string(),
                meaning: "有益的".to_string(),
                document_id: Some("doc_t1".to_string()),
                source_title: Some("译文来源".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        save_sentence(
            &conn,
            &SentenceDraft {
                entry_type: "structure".to_string(),
                original_text: block_text.to_string(),
                document_id: Some("doc_t1".to_string()),
                source_title: Some("译文来源".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        conn.execute("DELETE FROM documents WHERE id = 'doc_t1'", []).unwrap();
        assert_eq!(list_translation_marks(&conn, "doc_t1").unwrap().len(), 0);
        let kept_word = get_word(&conn, &word.id).unwrap().unwrap();
        assert_eq!(kept_word.document_id, None);
        assert_eq!(kept_word.source_title, "译文来源");
        let kept_sentence = list_sentence_book(&conn).unwrap();
        assert_eq!(kept_sentence.len(), 1);
        assert_eq!(kept_sentence[0].document_id, None);
        assert_eq!(kept_sentence[0].source_title, "译文来源");

        assert!(delete_translation_mark(&conn, &mark.id).unwrap() || true); // already cascaded
        drop(conn);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn translation_range_matches_uses_unicode_chars_not_bytes() {
        let text = "αβ中文𠮷尾";
        // α β 中 文 𠮷 尾 → indices 0..6
        assert!(translation_range_matches(text, 2, 4, "中文"));
        assert!(translation_range_matches(text, 4, 5, "𠮷"));
        assert!(translation_range_matches(text, 0, 2, "αβ"));
        assert!(!translation_range_matches(text, 0, 4, "αβ中"));
        assert!(!translation_range_matches(text, 4, 7, "𠮷尾"));
        assert!(!translation_range_matches(text, -1, 2, "αβ"));
        assert!(!translation_range_matches(text, 3, 3, ""));
    }
}
