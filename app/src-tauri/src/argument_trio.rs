//! Phase v0.3: argument trio (claim / evidence / reasoning) draft persistence.
//!
//! The user writes all three fields. This module only stores the draft in the
//! existing `learning_events` table (`output_saved`) and computes local,
//! deterministic completeness hints. It never calls a model and never writes
//! model-generated prose into the form.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MAX_TRIO_FIELD_CHARS: usize = 8000;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ArgumentTrio {
    pub id: String,
    pub document_id: String,
    pub block_id: Option<String>,
    pub session_id: Option<String>,
    #[serde(default)]
    pub claim: String,
    #[serde(default)]
    pub evidence: String,
    #[serde(default)]
    pub reasoning: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ArgumentTrioInput {
    pub document_id: String,
    #[serde(default)]
    pub block_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub claim: String,
    #[serde(default)]
    pub evidence: String,
    #[serde(default)]
    pub reasoning: String,
}

fn clean_optional(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn clean_field(value: &str, name: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.chars().count() > MAX_TRIO_FIELD_CHARS {
        return Err(format!("{name}_too_long"));
    }
    Ok(trimmed.to_string())
}

fn dedupe_key(document_id: &str, block_id: Option<&str>) -> String {
    match block_id {
        Some(block) if !block.is_empty() => format!("argument_trio:{document_id}:{block}"),
        _ => format!("argument_trio:{document_id}"),
    }
}

fn uuid_like() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let s = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{n:x}{s:x}")
}

/// Validate that the document (and optional block/session) exist and agree.
fn ensure_targets(
    conn: &Connection,
    document_id: &str,
    block_id: Option<&str>,
    session_id: Option<&str>,
) -> Result<(), String> {
    let doc_exists: i64 = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM documents WHERE id=?1)",
            params![document_id],
            |row| row.get(0),
        )
        .map_err(|e| format!("db_error: {e}"))?;
    if doc_exists != 1 {
        return Err("document_not_found".into());
    }
    if let Some(block) = block_id {
        let owner: Option<String> = conn
            .query_row(
                "SELECT document_id FROM document_blocks WHERE id=?1",
                params![block],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("db_error: {e}"))?;
        match owner {
            None => return Err("block_not_found".into()),
            Some(owner_doc) if owner_doc != document_id => {
                return Err("block_document_mismatch".into())
            }
            Some(_) => {}
        }
    }
    if let Some(session) = session_id {
        let owner: Option<String> = conn
            .query_row(
                "SELECT document_id FROM reading_sessions WHERE id=?1",
                params![session],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("db_error: {e}"))?;
        match owner {
            None => return Err("session_not_found".into()),
            Some(owner_doc) if owner_doc != document_id => {
                return Err("session_document_mismatch".into())
            }
            Some(_) => {}
        }
    }
    Ok(())
}

/// Create or replace the argument trio draft for a document (and optional block).
pub fn save(conn: &Connection, input: &ArgumentTrioInput) -> Result<ArgumentTrio, String> {
    let document_id = input.document_id.trim();
    if document_id.is_empty() {
        return Err("document_id_required".into());
    }
    let block_id = clean_optional(input.block_id.clone());
    let session_id = clean_optional(input.session_id.clone());
    let claim = clean_field(&input.claim, "claim")?;
    let evidence = clean_field(&input.evidence, "evidence")?;
    let reasoning = clean_field(&input.reasoning, "reasoning")?;
    ensure_targets(conn, document_id, block_id.as_deref(), session_id.as_deref())?;

    let key = dedupe_key(document_id, block_id.as_deref());
    let payload = json!({
        "kind": "argument_trio",
        "form": "claim_evidence_reasoning",
        "claim": claim,
        "evidence": evidence,
        "reasoning": reasoning,
    })
    .to_string();

    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM learning_events WHERE dedupe_key=?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("db_error: {e}"))?;

    if let Some(id) = existing_id {
        conn.execute(
            "UPDATE learning_events
             SET session_id=COALESCE(?1, session_id), block_id=?2, payload_json=?3,
                 created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE id=?4",
            params![session_id, block_id, payload, id],
        )
        .map_err(|e| format!("db_error: {e}"))?;
    } else {
        conn.execute(
            "INSERT INTO learning_events(id,session_id,document_id,block_id,event_type,dedupe_key,payload_json)
             VALUES(?1,?2,?3,?4,'output_saved',?5,?6)",
            params![
                format!("evt_arg_{}", uuid_like()),
                session_id,
                document_id,
                block_id,
                key,
                payload
            ],
        )
        .map_err(|e| format!("db_error: {e}"))?;
    }
    get(conn, document_id, block_id.as_deref())?.ok_or_else(|| "argument_trio_not_saved".into())
}

/// Read the saved argument trio for a document (and optional block).
pub fn get(
    conn: &Connection,
    document_id: &str,
    block_id: Option<&str>,
) -> Result<Option<ArgumentTrio>, String> {
    let document_id = document_id.trim();
    if document_id.is_empty() {
        return Err("document_id_required".into());
    }
    let block_id = clean_optional(block_id.map(|v| v.to_string()));
    let key = dedupe_key(document_id, block_id.as_deref());
    let row: Option<(String, Option<String>, Option<String>, Option<String>, String, String)> = conn
        .query_row(
            "SELECT id,session_id,document_id,block_id,payload_json,created_at
             FROM learning_events WHERE dedupe_key=?1",
            params![key],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("db_error: {e}"))?;
    let Some((id, session_id, row_document_id, row_block_id, payload_json, created_at)) = row else {
        return Ok(None);
    };
    let payload: Value = serde_json::from_str(&payload_json).map_err(|_| "invalid_saved_payload")?;
    if payload.get("kind").and_then(Value::as_str) != Some("argument_trio") {
        return Ok(None);
    }
    let text = |key: &str| -> String {
        payload
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    Ok(Some(ArgumentTrio {
        id,
        document_id: row_document_id.unwrap_or_else(|| document_id.to_string()),
        block_id: row_block_id,
        session_id,
        claim: text("claim"),
        evidence: text("evidence"),
        reasoning: text("reasoning"),
        updated_at: created_at,
    }))
}

/// Local-only, deterministic hints about missing pieces of the user's trio.
/// It never paraphrases or completes the user's text.
pub fn hints(claim: &str, evidence: &str, reasoning: &str) -> Value {
    let claim = claim.trim();
    let evidence = evidence.trim();
    let reasoning = reasoning.trim();
    let fields = [("claim", claim), ("evidence", evidence), ("reasoning", reasoning)];
    let mut missing: Vec<String> = Vec::new();
    let mut hints: Vec<String> = Vec::new();
    for (key, value) in fields {
        if value.is_empty() {
            missing.push(key.to_string());
            hints.push(missing_hint(key).to_string());
        }
    }
    for (key, value) in fields {
        if !value.is_empty() && value.chars().count() < 12 {
            hints.push(short_hint(key).to_string());
        }
    }
    if missing.is_empty() {
        hints.push(
            "三栏均由你自己填写。请再核对：主张是否明确、证据是否来自原文、推理是否只依赖所给证据。"
                .to_string(),
        );
    }
    json!({
        "missing": missing,
        "hints": hints,
        "ready": missing.is_empty(),
    })
}

fn missing_hint(key: &str) -> &'static str {
    match key {
        "claim" => "先写出这段话的核心主张：作者希望读者接受什么判断？",
        "evidence" => "从原文找出一句能直接支持主张的证据，并保留它在原文中的位置。",
        _ => "补上连接证据与主张的推理：这条证据说明了什么，为什么能支持主张？",
    }
}

fn short_hint(key: &str) -> &'static str {
    match key {
        "claim" => "主张还比较短：可以补充判断的具体对象，但不要加入原文没有的信息。",
        "evidence" => "证据还比较短：请确认摘录足以支持主张，必要时重新从原文选择。",
        _ => "推理还比较短：尝试把“证据说明了什么”和“所以主张成立”之间的步骤写清楚。",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> (Connection, std::path::PathBuf) {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("rr_v03_trio_{}.sqlite", uuid_like()));
        let backup = dir.join(format!("rr_v03_trio_backup_{}", uuid_like()));
        let (conn, _) = crate::db::open_and_migrate(&path, &backup).unwrap();
        conn.execute(
            "INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin)
             VALUES('doc_trio','Trio doc','a.pdf','/tmp/a.pdf',?1,1,'ok','user')",
            params!["a".repeat(64)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO document_blocks(id,document_id,page_index,order_index,text,text_hash,kind)
             VALUES('blk_trio','doc_trio',1,0,'Some source text.',?1,'body')",
            params!["b".repeat(64)],
        )
        .unwrap();
        (conn, path)
    }

    #[test]
    fn hints_are_local_and_deterministic() {
        let empty = hints("", "", "");
        assert_eq!(empty["missing"], json!(["claim", "evidence", "reasoning"]));
        assert_eq!(empty["ready"], json!(false));
        assert_eq!(empty["hints"].as_array().unwrap().len(), 3);
        let full = hints(
            "这项研究的主要主张是干预组优于对照组。",
            "原文报告干预组的应答率更高。",
            "应答率差异说明干预与更好的结局相关。",
        );
        assert_eq!(full["missing"], json!([]));
        assert_eq!(full["ready"], json!(true));
        assert!(full["hints"][0].as_str().unwrap().contains("请再核对"));
    }

    #[test]
    fn roundtrip_and_upsert() {
        let (conn, _p) = temp_db();
        let input = ArgumentTrioInput {
            document_id: "doc_trio".into(),
            block_id: Some("blk_trio".into()),
            session_id: None,
            claim: "作者主张治疗有效。".into(),
            evidence: "原文报告缓解率提高。".into(),
            reasoning: String::new(),
        };
        let saved = save(&conn, &input).unwrap();
        assert_eq!(saved.block_id.as_deref(), Some("blk_trio"));
        assert_eq!(saved.claim, "作者主张治疗有效。");
        let again = save(
            &conn,
            &ArgumentTrioInput {
                reasoning: "缓解率提高支持了治疗有效的判断。".into(),
                ..input.clone()
            },
        )
        .unwrap();
        assert_eq!(again.id, saved.id);
        assert_eq!(again.reasoning, "缓解率提高支持了治疗有效的判断。");
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM learning_events WHERE event_type='output_saved' AND dedupe_key='argument_trio:doc_trio:blk_trio'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
        let got = get(&conn, "doc_trio", Some("blk_trio")).unwrap().unwrap();
        assert_eq!(got.evidence, "原文报告缓解率提高。");
        assert!(get(&conn, "doc_trio", None).unwrap().is_none());
    }

    #[test]
    fn rejects_unknown_targets() {
        let (conn, _p) = temp_db();
        let missing_doc = save(
            &conn,
            &ArgumentTrioInput {
                document_id: "doc_missing".into(),
                ..ArgumentTrioInput::default()
            },
        );
        assert_eq!(missing_doc.unwrap_err(), "document_not_found");
        let missing_block = save(
            &conn,
            &ArgumentTrioInput {
                document_id: "doc_trio".into(),
                block_id: Some("blk_missing".into()),
                ..ArgumentTrioInput::default()
            },
        );
        assert_eq!(missing_block.unwrap_err(), "block_not_found");
    }
}
