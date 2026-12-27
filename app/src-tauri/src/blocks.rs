//! P1-03: deterministic paragraph/block candidates and local block search.
//!
//! The frontend computes line geometry with PDF.js; this module validates and
//! stores blocks atomically, deterministically splits oversized text, and owns
//! FTS synchronization through the v1 triggers.

use crate::db;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::fmt;

pub const BLOCK_EXTRACTOR_VERSION: &str = "pdfjs-6.5.438/block-extractor-v1";
pub const BLOCK_MAX_CHARS: usize = 1200;
pub const BLOCK_KINDS: [&str; 8] = [
    "body",
    "heading",
    "caption",
    "table",
    "formula",
    "reference_list",
    "header_footer",
    "other",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockRectInput {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockInput {
    pub page_index: i64,
    pub kind: String,
    pub confidence: f64,
    pub text: String,
    pub rects: Vec<BlockRectInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageBlockCount {
    pub page_index: i64,
    pub block_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockWriteOutcome {
    pub document_id: String,
    pub extractor_version: String,
    pub input_block_count: usize,
    pub stored_block_count: usize,
    pub split_block_count: usize,
    pub pages: Vec<PageBlockCount>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BlockError {
    pub kind: String,
    pub message: String,
}

impl BlockError {
    fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            kind: kind.to_string(),
            message: message.into(),
        }
    }
}

impl fmt::Display for BlockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for BlockError {}

pub type BlockResult<T> = Result<T, BlockError>;

fn err(kind: &str, context: &str, e: impl fmt::Display) -> BlockError {
    BlockError::new(kind, format!("{context}: {e}"))
}

pub fn split_block_text(text: &str) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.chars().count() <= BLOCK_MAX_CHARS {
        return vec![trimmed.to_string()];
    }
    let mut chunks = Vec::new();
    let mut rest = trimmed;
    while rest.chars().count() > BLOCK_MAX_CHARS {
        // Deterministic boundary: prefer the last newline within limit, then
        // sentence punctuation, then whitespace, then a hard character cut.
        let char_indices: Vec<(usize, char)> = rest.char_indices().collect();
        let hard_end = char_indices[BLOCK_MAX_CHARS].0;
        let candidate = &rest[..hard_end];
        let mut cut = candidate
            .rfind('\n')
            .filter(|&i| i > BLOCK_MAX_CHARS / 3);
        if cut.is_none() {
            for (i, ch) in candidate.char_indices().rev() {
                if matches!(ch, '.' | '!' | '?' | '。' | '！' | '？') && i > BLOCK_MAX_CHARS / 3 {
                    cut = Some(i + ch.len_utf8());
                    break;
                }
            }
        }
        if cut.is_none() {
            cut = candidate
                .rfind(char::is_whitespace)
                .filter(|&i| i > BLOCK_MAX_CHARS / 3);
        }
        let cut = cut.unwrap_or(hard_end);
        let piece = rest[..cut].trim();
        if !piece.is_empty() {
            chunks.push(piece.to_string());
        }
        rest = rest[cut..].trim_start();
    }
    if !rest.is_empty() {
        chunks.push(rest.to_string());
    }
    chunks
}

fn validate_blocks(
    page_count: i64,
    blocks: &[BlockInput],
) -> BlockResult<Vec<Vec<BlockInput>>> {
    let mut per_page: Vec<Vec<BlockInput>> = (0..page_count.max(0))
        .map(|_| Vec::new())
        .collect();
    for block in blocks {
        if block.page_index < 1 || block.page_index > page_count {
            return Err(BlockError::new(
                "invalid_blocks",
                format!("page_index {} outside 1..={page_count}", block.page_index),
            ));
        }
        if !BLOCK_KINDS.contains(&block.kind.as_str()) {
            return Err(BlockError::new(
                "invalid_blocks",
                format!("unknown block kind {}", block.kind),
            ));
        }
        if !block.confidence.is_finite() || !(0.0..=1.0).contains(&block.confidence) {
            return Err(BlockError::new(
                "invalid_blocks",
                "confidence must be finite and within 0..=1",
            ));
        }
        if block.text.trim().is_empty() {
            return Err(BlockError::new(
                "invalid_blocks",
                "block text must not be empty",
            ));
        }
        for rect in &block.rects {
            if ![rect.x, rect.y, rect.w, rect.h].iter().all(|v| v.is_finite())
                || rect.w <= 0.0
                || rect.h <= 0.0
                || rect.x < 0.0
                || rect.y < 0.0
                || rect.x + rect.w > 1.001
                || rect.y + rect.h > 1.001
            {
                return Err(BlockError::new(
                    "invalid_blocks",
                    "block rect is invalid or outside normalized page bounds",
                ));
            }
        }
        per_page[(block.page_index - 1) as usize].push(block.clone());
    }
    Ok(per_page)
}

fn block_id(document_id: &str, page_index: i64, order_index: i64) -> String {
    let prefix = document_id.strip_prefix("doc_").unwrap_or(document_id);
    let short = prefix.chars().take(16).collect::<String>();
    format!("blk_{short}_{page_index}_{order_index:04}")
}

pub fn replace_document_blocks(
    conn: &mut Connection,
    document_id: &str,
    extractor_version: &str,
    blocks: &[BlockInput],
) -> BlockResult<BlockWriteOutcome> {
    if extractor_version.trim().is_empty() {
        return Err(BlockError::new("invalid_extractor", "extractor_version is empty"));
    }
    let page_count: Option<i64> = conn
        .query_row(
            "SELECT page_count FROM documents WHERE id = ?1",
            params![document_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| err("db", "query document page_count", e))?;
    let page_count = page_count.ok_or_else(|| {
        BlockError::new("not_found", format!("document {document_id} not found"))
    })?;
    let per_page = validate_blocks(page_count, blocks)?;

    // Materialize output rows first so a bad input or split failure cannot
    // leave a half-replaced block set.
    struct PendingBlock {
        id: String,
        page_index: i64,
        order_index: i64,
        parent_block_id: Option<String>,
        text: String,
        text_hash: String,
        rects_json: String,
        kind: String,
        confidence: f64,
    }
    let mut pending: Vec<PendingBlock> = Vec::new();
    let mut pages: Vec<PageBlockCount> = Vec::new();
    let mut split_block_count = 0usize;
    for (page_zero, page_blocks) in per_page.iter().enumerate() {
        let page_index = page_zero as i64 + 1;
        let mut order_index = 0i64;
        let mut page_count_out = 0i64;
        for input in page_blocks {
            let pieces = split_block_text(&input.text);
            if pieces.is_empty() {
                continue;
            }
            split_block_count += pieces.len().saturating_sub(1);
            let first_id = block_id(document_id, page_index, order_index);
            for (piece_index, piece) in pieces.into_iter().enumerate() {
                let id = block_id(document_id, page_index, order_index);
                let rects_json = serde_json::to_string(&input.rects)
                    .map_err(|e| err("serialize", "serialize block rects", e))?;
                pending.push(PendingBlock {
                    id: id.clone(),
                    page_index,
                    order_index,
                    parent_block_id: if piece_index == 0 {
                        None
                    } else {
                        Some(first_id.clone())
                    },
                    text_hash: db::sha256_hex(piece.as_bytes()),
                    text: piece,
                    rects_json,
                    kind: input.kind.clone(),
                    confidence: input.confidence,
                });
                order_index += 1;
                page_count_out += 1;
            }
        }
        pages.push(PageBlockCount {
            page_index,
            block_count: page_count_out,
        });
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| err("db", "begin block transaction", e))?;
    tx.execute(
        "DELETE FROM document_blocks WHERE document_id = ?1 AND extractor_version = ?2",
        params![document_id, extractor_version],
    )
    .map_err(|e| err("db", "delete previous blocks", e))?;
    let stored_block_count = pending.len();
    for block in &pending {
        tx.execute(
            "INSERT INTO document_blocks (
                id, document_id, page_index, order_index, parent_block_id,
                text, text_hash, rects_json, kind, confidence, extractor_version
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                block.id,
                document_id,
                block.page_index,
                block.order_index,
                block.parent_block_id,
                block.text,
                block.text_hash,
                block.rects_json,
                block.kind,
                block.confidence,
                extractor_version
            ],
        )
        .map_err(|e| err("db", "insert document block", e))?;
    }
    tx.commit().map_err(|e| err("db", "commit blocks", e))?;

    Ok(BlockWriteOutcome {
        document_id: document_id.to_string(),
        extractor_version: extractor_version.to_string(),
        input_block_count: blocks.len(),
        stored_block_count,
        split_block_count,
        pages,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    fn temp_root() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "research-reader-p1-03-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn migrated() -> Connection {
        let root = temp_root();
        let conn = db::open_and_migrate(
            &root.join(db::DB_FILENAME),
            &root.join("backups"),
        )
        .unwrap()
        .0;
        conn.execute_batch(
            "INSERT INTO documents (
                id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin
             ) VALUES (
                'doc_blocktest','Blocks','blocks.pdf','pdfs/b.pdf',
                'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',2,'ok','pdf'
             );",
        )
        .unwrap();
        conn
    }

    fn block(page: i64, text: &str) -> BlockInput {
        BlockInput {
            page_index: page,
            kind: "body".to_string(),
            confidence: 0.85,
            text: text.to_string(),
            rects: vec![BlockRectInput {
                x: 0.1,
                y: 0.1,
                w: 0.8,
                h: 0.05,
            }],
        }
    }

    fn scalar(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn replace_blocks_writes_fts_and_is_idempotent() {
        let mut conn = migrated();
        let blocks = vec![
            block(1, "First paragraph about findings."),
            block(1, "Second paragraph about methods."),
            block(2, "Page two conclusion."),
        ];
        let out = replace_document_blocks(&mut conn, "doc_blocktest", BLOCK_EXTRACTOR_VERSION, &blocks).unwrap();
        assert_eq!(out.stored_block_count, 3);
        assert_eq!(out.split_block_count, 0);
        let ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM document_blocks ORDER BY page_index, order_index")
                .unwrap();
            stmt.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
        };
        assert_eq!(ids[0], "blk_blocktest_1_0000");
        assert_eq!(ids[1], "blk_blocktest_1_0001");
        assert_eq!(ids[2], "blk_blocktest_2_0000");
        assert_eq!(scalar(&conn, "SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'findings'"), 1);
        assert_eq!(scalar(&conn, "SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'conclusion'"), 1);
        // Replacing must remove old blocks (and FTS rows) then insert new ones.
        let out2 = replace_document_blocks(
            &mut conn,
            "doc_blocktest",
            BLOCK_EXTRACTOR_VERSION,
            &[block(1, "Replacement only about methods.")],
        )
        .unwrap();
        assert_eq!(out2.stored_block_count, 1);
        assert_eq!(scalar(&conn, "SELECT COUNT(*) FROM document_blocks"), 1);
        assert_eq!(scalar(&conn, "SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'findings'"), 0);
        assert_eq!(scalar(&conn, "SELECT COUNT(*) FROM document_blocks_fts WHERE document_blocks_fts MATCH 'Replacement'"), 1);
    }

    #[test]
    fn oversized_text_splits_deterministically_with_parent_links() {
        let mut conn = migrated();
        let long = (0..80)
            .map(|i| format!("Sentence {i} has enough words to build a long paragraph."))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(long.chars().count() > BLOCK_MAX_CHARS);
        let out = replace_document_blocks(
            &mut conn,
            "doc_blocktest",
            BLOCK_EXTRACTOR_VERSION,
            &[block(1, &long)],
        )
        .unwrap();
        assert!(out.stored_block_count > 1);
        assert_eq!(out.split_block_count, out.stored_block_count - 1);
        let mut stmt = conn
            .prepare("SELECT id, text, parent_block_id, order_index FROM document_blocks ORDER BY order_index")
            .unwrap();
        let rows: Vec<(String, String, Option<String>, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert!(rows.iter().all(|(_, text, _, _)| text.chars().count() <= BLOCK_MAX_CHARS));
        let first_id = &rows[0].0;
        assert!(rows[0].2.is_none());
        assert!(rows[1..].iter().all(|(_, _, parent, _)| parent.as_ref() == Some(first_id)));
        // Boundary whitespace is trimmed on split; joining with a space restores
        // the readable text without losing any words.
        assert_eq!(
            rows.iter().map(|(_, t, _, _)| t.as_str()).collect::<Vec<_>>().join(" "),
            long.trim()
        );
    }

    #[test]
    fn invalid_blocks_do_not_modify_existing_rows() {
        let mut conn = migrated();
        replace_document_blocks(
            &mut conn,
            "doc_blocktest",
            BLOCK_EXTRACTOR_VERSION,
            &[block(1, "Keep me.")],
        )
        .unwrap();
        let mut bad = block(1, "Bad page");
        bad.page_index = 3;
        assert_eq!(
            replace_document_blocks(&mut conn, "doc_blocktest", BLOCK_EXTRACTOR_VERSION, &[bad])
                .unwrap_err()
                .kind,
            "invalid_blocks"
        );
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM document_blocks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let mut bad_kind = block(1, "Bad kind");
        bad_kind.kind = "nonsense".to_string();
        assert!(replace_document_blocks(&mut conn, "doc_blocktest", BLOCK_EXTRACTOR_VERSION, &[bad_kind]).is_err());
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM document_blocks", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }
}
