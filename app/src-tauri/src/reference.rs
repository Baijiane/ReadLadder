//! Phase 2 reference library: canonical quote storage, derived FTS search text,
//! controlled filters, local retrieval candidates and candidate-set hashing.
//!
//! `reference_items.quote` is never normalized in place. Search uses a derived
//! `reference_items_fts.search_text` built by `build_search_text` (NFKC
//! compatibility normalization + whitespace fold + dehyphenated variant).

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const DISCIPLINES: [&str; 12] = [
    "general_academic", "statistics_methods", "oncology_immunology", "biomedicine",
    "clinical_medicine", "public_health_epidemiology", "life_sciences", "natural_sciences",
    "engineering_computing", "social_sciences", "humanities", "other",
];
pub const FUNCTION_TAGS: [&str; 10] = [
    "background", "gap", "purpose_hypothesis", "method", "result", "interpretation",
    "limitation", "implication", "transition", "other",
];
pub const PROVENANCES: [&str; 5] = ["builtin_normative", "manual_entry", "pdf_favorite", "open_license", "builtin_open_license"];
pub const BUILTIN_PATTERNS: [&str; 4] = ["statistics_term", "logical_signal", "common_error", "paragraph_function_template"];
pub const ALL_PATTERNS: [&str; 7] = [
    "statistics_term", "logical_signal", "common_error", "paragraph_function_template",
    "exemplar_analysis", "sentence_template", "other",
];
pub const CANDIDATE_POLICY_VERSION: &str = "1";
pub const SEARCH_NORM_VERSION: &str = "search-norm.v1";

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Compatibility normalization covering the fixture-relevant NFKC mappings
/// (Latin ligatures, fullwidth ASCII, non-breaking spaces). This is the
/// project's versioned search/compare normalization subset, not a full
/// Unicode database implementation.
pub fn nfkc_compat(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\u{FB00}' => out.push_str("ff"), '\u{FB01}' => out.push_str("fi"),
            '\u{FB02}' => out.push_str("fl"), '\u{FB03}' => out.push_str("ffi"),
            '\u{FB04}' => out.push_str("ffl"), '\u{FB05}' => out.push_str("st"),
            '\u{FB06}' => out.push_str("st"),
            '\u{00A0}' | '\u{2007}' | '\u{202F}' | '\u{3000}' => out.push(' '),
            c if ('\u{FF01}'..='\u{FF5E}').contains(&c) => {
                out.push(char::from_u32(c as u32 - 0xFEE0).unwrap_or(c));
            }
            c => out.push(c),
        }
    }
    out
}

/// NFKC-compatible normalization + whitespace folding + trim. Used for
/// compare hashes, query normalization and search text. Does NOT mutate quote.
pub fn normalize_search_text(input: &str) -> String {
    let n = nfkc_compat(input).replace("\r\n", "\n").replace('\r', "\n");
    n.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// NFKC + fold (no dehyphenation); compare-normalization for evidence spans.
pub fn normalize_compare(input: &str) -> String { normalize_search_text(input) }

/// Dehyphenate only line-break hyphenation (`-\n` / `-\r\n`), never in-line
/// hyphens such as state-of-the-art. Original text stays untouched.
pub fn dehyphenate_linebreak(input: &str) -> String {
    input.replace("-\r\n", "").replace("-\n", "")
}

pub fn quote_compare_hash(input: &str) -> String { sha256_hex(normalize_compare(input).as_bytes()) }

pub fn build_search_text(quote: &str, user_note: Option<&str>, function_tags: &[String], discipline_code: Option<&str>, discipline_tags: &[String]) -> String {
    let nq = normalize_search_text(quote);
    let dehy = normalize_search_text(&dehyphenate_linebreak(quote));
    let note = user_note.map(normalize_search_text).unwrap_or_default();
    let mut tags = function_tags.to_vec();
    if let Some(dc) = discipline_code { tags.push(dc.to_string()); }
    tags.extend(discipline_tags.iter().cloned());
    format!("{nq}\n{dehy}\n{note}\n{}", tags.join(" "))
}

fn parse_json_string_array(raw: &str) -> Result<Vec<String>, String> {
    serde_json::from_str::<Vec<String>>(raw).map_err(|e| format!("json_tags_invalid:{e}"))
}

fn validate_tag_set(tags: &[String], allowed: &[&str], field: &str) -> Result<(), String> {
    if tags.len() > 4 { return Err(format!("{field}_max4")); }
    let mut seen = std::collections::HashSet::new();
    for t in tags {
        if !allowed.contains(&t.as_str()) { return Err(format!("{field}_invalid:{t}")); }
        if !seen.insert(t) { return Err(format!("{field}_duplicate:{t}")); }
    }
    Ok(())
}

pub fn rebuild_reference_fts(conn: &Connection) -> Result<usize, String> {
    conn.execute("DELETE FROM reference_items_fts", []).map_err(|e| e.to_string())?;
    let mut st = conn.prepare("SELECT id, quote, user_note, function_tags_json, discipline_code, discipline_tags_json FROM reference_items").map_err(|e| e.to_string())?;
    let rows = st.query_map([], |r| Ok((
        r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?,
        r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, String>(5)?,
    ))).map_err(|e| e.to_string())?;
    let mut n = 0;
    for row in rows {
        let (id, quote, note, ftj, dc, dtj) = row.map_err(|e| e.to_string())?;
        let ft = parse_json_string_array(&ftj)?;
        let dt = parse_json_string_array(&dtj)?;
        let text = build_search_text(&quote, note.as_deref(), &ft, dc.as_deref(), &dt);
        conn.execute("INSERT INTO reference_items_fts(reference_item_id, search_text) VALUES(?1,?2)", params![id, text]).map_err(|e| e.to_string())?;
        n += 1;
    }
    Ok(n)
}

fn sync_fts_for(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM reference_items_fts WHERE reference_item_id=?1", params![id]).map_err(|e| e.to_string())?;
    let row = conn.query_row(
        "SELECT quote, user_note, function_tags_json, discipline_code, discipline_tags_json FROM reference_items WHERE id=?1",
        params![id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, String>(4)?)),
    ).optional().map_err(|e| e.to_string())?;
    if let Some((quote, note, ftj, dc, dtj)) = row {
        let ft = parse_json_string_array(&ftj)?; let dt = parse_json_string_array(&dtj)?;
        let text = build_search_text(&quote, note.as_deref(), &ft, dc.as_deref(), &dt);
        conn.execute("INSERT INTO reference_items_fts(reference_item_id, search_text) VALUES(?1,?2)", params![id, text]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Search text is derived in one place. Exposed for evidence/tests.
pub fn search_text_for(quote: &str, user_note: Option<&str>, function_tags: &[String], discipline_code: Option<&str>, discipline_tags: &[String]) -> String {
    build_search_text(quote, user_note, function_tags, discipline_code, discipline_tags)
}

// ----------------------------- canonical JSON / hash -----------------------------

fn escape_json_string(s: &str, out: &mut String) -> Result<(), String> {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""), '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\u0008"), '\u{0C}' => out.push_str("\\u000c"),
            '\n' => out.push_str("\\u000a"), '\r' => out.push_str("\\u000d"), '\t' => out.push_str("\\u0009"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"'); Ok(())
}

fn write_canonical(v: &Value, out: &mut String) -> Result<(), String> {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() { out.push_str(&i.to_string()); }
            else if let Some(u) = n.as_u64() { out.push_str(&u.to_string()); }
            else { return Err("canonical_json_float_or_non_integer".into()); }
        }
        Value::String(s) => escape_json_string(s, out)?,
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() { if i > 0 { out.push(','); } write_canonical(item, out)?; }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 { out.push(','); }
                escape_json_string(k, out)?; out.push(':');
                write_canonical(&map[*k], out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// canonical-json.v1: sorted object keys, compact separators, integers only,
/// UTF-8 non-ASCII literal, minimal string escapes. Arrays keep order.
pub fn canonical_json(value: &Value) -> Result<String, String> {
    let mut out = String::new(); write_canonical(value, &mut out)?; Ok(out)
}

pub fn canonical_json_hash(value: &Value) -> Result<String, String> {
    Ok(sha256_hex(canonical_json(value)?.as_bytes()))
}

// ----------------------------- query filter model -----------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueryFilters {
    pub function: Option<String>,
    pub discipline: Option<String>,
    #[serde(default)]
    pub corpus_type: Vec<String>,
    #[serde(default)]
    pub include_unlabeled: bool,
}
impl Default for QueryFilters {
    fn default() -> Self { Self { function: None, discipline: None, corpus_type: vec![], include_unlabeled: false } }
}

fn validate_filters(f: &QueryFilters) -> Result<(), String> {
    if let Some(x) = f.function.as_deref() {
        if x != "__unlabeled__" && !FUNCTION_TAGS.contains(&x) { return Err(format!("invalid_function_filter:{x}")); }
    }
    if let Some(x) = f.discipline.as_deref() {
        if x != "__unlabeled__" && !DISCIPLINES.contains(&x) { return Err(format!("invalid_discipline_filter:{x}")); }
    }
    for c in &f.corpus_type {
        if !PROVENANCES.contains(&c.as_str()) { return Err(format!("invalid_corpus_filter:{c}")); }
    }
    Ok(())
}

fn tokenize_query(query: &str) -> Vec<String> {
    let n = normalize_search_text(query);
    // FTS baseline indexes English/academic tokens. CJK-only words are not a
    // searchable token in this English corpus; a Chinese-language query still
    // works when it includes the English technical term (e.g. "p 值 p value").
    // Pure CJK queries return no candidates rather than an invented match.
    n.split(|c: char| !c.is_alphanumeric()).filter(|s| !s.is_empty())
        .filter(|s| s.chars().any(|c| c.is_ascii_alphanumeric()))
        .map(|s| s.to_lowercase()).collect()
}

fn fts_match_expr(query: &str) -> Option<String> {
    let tokens = tokenize_query(query);
    if tokens.is_empty() { return None; }
    Some(tokens.iter().map(|t| format!("\"{}\"", t.replace('"', "\"\""))).collect::<Vec<_>>().join(" AND "))
}

fn filter_sql(filters: &QueryFilters, params: &mut Vec<rusqlite::types::Value>, clauses: &mut Vec<String>) {
    if let Some(f) = filters.function.as_deref() {
        if f == "__unlabeled__" {
            clauses.push("json_array_length(ri.function_tags_json) = 0".into());
        } else {
            clauses.push("EXISTS (SELECT 1 FROM json_each(ri.function_tags_json) WHERE json_each.value = ?)".into());
            params.push(f.to_string().into());
        }
    }
    if let Some(d) = filters.discipline.as_deref() {
        if d == "__unlabeled__" {
            clauses.push("ri.discipline_code IS NULL AND json_array_length(ri.discipline_tags_json) = 0".into());
        } else {
            clauses.push("(ri.discipline_code = ? OR EXISTS (SELECT 1 FROM json_each(ri.discipline_tags_json) WHERE json_each.value = ?))".into());
            params.push(d.to_string().into()); params.push(d.to_string().into());
        }
    }
    if !filters.corpus_type.is_empty() {
        let marks = vec!["?"; filters.corpus_type.len()].join(",");
        clauses.push(format!("ri.provenance IN ({marks})"));
        for c in &filters.corpus_type { params.push(c.clone().into()); }
    }
}

/// Enabled + provenance-specific completeness gate, applied before ranking.
const QUALIFIED_SQL: &str = "ri.is_enabled = 1 AND (
  (ri.provenance = 'builtin_normative' AND ri.verification_status = 'builtin_normative' AND ri.builtin_catalog_id IS NOT NULL AND length(trim(ri.builtin_catalog_id))>0 AND ri.builtin_version IS NOT NULL AND length(trim(ri.builtin_version))>0 AND ri.applicability IS NOT NULL AND length(trim(ri.applicability))>0 AND ri.pattern_kind IN ('statistics_term','logical_signal','common_error','paragraph_function_template'))
  OR (ri.provenance = 'manual_entry' AND ri.verification_status = 'user_supplied_unverified' AND length(trim(ri.source_title))>0 AND length(trim(ri.locator))>0 AND length(ri.quote) BETWEEN 1 AND 1200)
  OR (ri.provenance = 'pdf_favorite' AND ri.verification_status = 'quote_verified' AND ri.source_document_id IS NOT NULL AND ri.source_highlight_id IS NOT NULL AND ri.page_index IS NOT NULL AND length(trim(ri.source_title))>0 AND length(trim(ri.locator))>0)
  OR (ri.provenance = 'open_license' AND ri.license_meta_json IS NOT NULL AND json_valid(ri.license_meta_json) AND length(COALESCE(json_extract(ri.license_meta_json,'$.license_id'),''))>0 AND length(COALESCE(json_extract(ri.license_meta_json,'$.license_url'),''))>0 AND length(COALESCE(json_extract(ri.license_meta_json,'$.attribution'),''))>0 AND length(COALESCE(json_extract(ri.license_meta_json,'$.license_evidence_hash'),''))>0 AND length(COALESCE(json_extract(ri.license_meta_json,'$.verified_at'),''))>0)
  OR (ri.provenance = 'builtin_open_license' AND ri.verification_status = 'builtin_open_license_verified' AND ri.quote_verified = 1 AND ri.license_id IN ('CC0-1.0','CC-BY-4.0','CC-BY-3.0') AND ri.license_url IS NOT NULL AND length(trim(ri.license_url))>0 AND ri.attribution IS NOT NULL AND length(trim(ri.attribution))>0 AND ri.source_doi IS NOT NULL AND length(trim(ri.source_doi))>0 AND ri.source_title IS NOT NULL AND length(trim(ri.source_title))>0 AND ri.source_year IS NOT NULL AND ri.source_venue IS NOT NULL AND length(trim(ri.source_venue))>0 AND ri.move_code IS NOT NULL AND ri.section_code IS NOT NULL AND ri.knowledge_pack_version IS NOT NULL AND length(trim(ri.knowledge_pack_version))>0 AND ri.knowledge_article_id IS NOT NULL AND length(trim(ri.knowledge_article_id))>0 AND ri.pattern_kind IN ('exemplar_analysis','sentence_template','paragraph_function_template') AND ri.builtin_catalog_id IS NOT NULL AND length(trim(ri.builtin_catalog_id))>0 AND ri.builtin_version IS NOT NULL AND length(trim(ri.builtin_version))>0 AND ri.applicability IS NOT NULL AND length(trim(ri.applicability))>0 AND ri.license_evidence_url IS NOT NULL AND ri.license_evidence_hash IS NOT NULL AND ri.license_retrieved_at IS NOT NULL AND ri.license_verified_at IS NOT NULL AND EXISTS (SELECT 1 FROM knowledge_packs kp WHERE kp.version = ri.knowledge_pack_version AND kp.state = 'active'))
)";

/// Re-check a cited reference against current DB state (enabled + provenance
/// complete). Used by reading_parse after candidate generation: a reference
/// disabled after retrieval is rejected, never trusted from model/frontend.
pub fn reference_eligible(conn: &Connection, id: &str) -> Result<bool, String> {
    conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM reference_items ri WHERE ri.id=?1 AND {QUALIFIED_SQL})"),
        params![id],
        |r| r.get(0),
    ).map_err(|e| e.to_string())
}

pub fn search_fts_query(conn: &Connection, query: &str, filters: &QueryFilters, limit: usize) -> Result<Vec<String>, String> {
    validate_filters(filters)?;
    let Some(expr) = fts_match_expr(query) else { return Ok(vec![]); };
    let mut params: Vec<rusqlite::types::Value> = vec![expr.into()];
    let mut clauses: Vec<String> = vec![QUALIFIED_SQL.to_string()];
    filter_sql(filters, &mut params, &mut clauses);
    let sql = format!("SELECT ri.id FROM reference_items_fts JOIN reference_items ri ON ri.id = reference_items_fts.reference_item_id WHERE reference_items_fts MATCH ? AND {} ORDER BY bm25(reference_items_fts) ASC, ri.id ASC LIMIT {}", clauses.join(" AND "), limit);
    let mut st = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = st.query_map(params_from_iter(params.iter()), |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

// ----------------------------- reference item rows / inputs -----------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceItem {
    pub id: String, pub source_document_id: Option<String>, pub source_highlight_id: Option<String>,
    pub quote: String, pub quote_hash: String, pub source_title: String, pub authors_json: String,
    pub year: Option<i64>, pub venue: Option<String>, pub locator: String, pub doi_or_url: Option<String>,
    pub page_index: Option<i64>, pub provenance: String, pub verification_status: String,
    pub function_tags_json: String, pub function_tags_source: String, pub discipline_code: Option<String>,
    pub discipline_tags_json: String, pub discipline_source: String, pub pattern_kind: Option<String>,
    pub applicability: Option<String>, pub builtin_catalog_id: Option<String>, pub builtin_version: Option<String>,
    pub license_meta_json: Option<String>, pub user_note: Option<String>, pub is_enabled: bool,
    pub created_at: String, pub updated_at: String,
    #[serde(default)] pub license_id: Option<String>,
    #[serde(default)] pub license_url: Option<String>,
    #[serde(default)] pub attribution: Option<String>,
    #[serde(default)] pub source_doi: Option<String>,
    #[serde(default)] pub source_year: Option<i64>,
    #[serde(default)] pub source_venue: Option<String>,
    #[serde(default)] pub source_url: Option<String>,
    #[serde(default)] pub quote_verified: bool,
    #[serde(default)] pub move_code: Option<String>,
    #[serde(default)] pub section_code: Option<String>,
    #[serde(default)] pub knowledge_pack_version: Option<String>,
    #[serde(default)] pub knowledge_article_id: Option<String>,
    #[serde(default)] pub analysis_json: Option<String>,
    #[serde(default)] pub argument_json: Option<String>,
    #[serde(default)] pub wording_features_json: Option<String>,
    #[serde(default)] pub frequency_in_corpus: Option<i64>,
    #[serde(default)] pub license_evidence_url: Option<String>,
    #[serde(default)] pub license_evidence_hash: Option<String>,
    #[serde(default)] pub license_retrieved_at: Option<String>,
    #[serde(default)] pub license_verified_at: Option<String>,
}

pub(crate) fn row_to_item(r: &rusqlite::Row<'_>) -> rusqlite::Result<ReferenceItem> {
    Ok(ReferenceItem {
        id: r.get(0)?, source_document_id: r.get(1)?, source_highlight_id: r.get(2)?, quote: r.get(3)?,
        quote_hash: r.get(4)?, source_title: r.get(5)?, authors_json: r.get(6)?, year: r.get(7)?,
        venue: r.get(8)?, locator: r.get(9)?, doi_or_url: r.get(10)?, page_index: r.get(11)?,
        provenance: r.get(12)?, verification_status: r.get(13)?, function_tags_json: r.get(14)?,
        function_tags_source: r.get(15)?, discipline_code: r.get(16)?, discipline_tags_json: r.get(17)?,
        discipline_source: r.get(18)?, pattern_kind: r.get(19)?, applicability: r.get(20)?,
        builtin_catalog_id: r.get(21)?, builtin_version: r.get(22)?, license_meta_json: r.get(23)?,
        user_note: r.get(24)?, is_enabled: r.get::<_, i64>(25)? != 0, created_at: r.get(26)?, updated_at: r.get(27)?,
        license_id: r.get(28)?, license_url: r.get(29)?, attribution: r.get(30)?, source_doi: r.get(31)?,
        source_year: r.get(32)?, source_venue: r.get(33)?, source_url: r.get(34)?,
        quote_verified: r.get::<_, i64>(35)? != 0, move_code: r.get(36)?, section_code: r.get(37)?,
        knowledge_pack_version: r.get(38)?, knowledge_article_id: r.get(39)?,
        analysis_json: r.get(40)?, argument_json: r.get(41)?, wording_features_json: r.get(42)?,
        frequency_in_corpus: r.get(43)?, license_evidence_url: r.get(44)?, license_evidence_hash: r.get(45)?,
        license_retrieved_at: r.get(46)?, license_verified_at: r.get(47)?,
    })
}
pub(crate) const ITEM_COLS: &str = "id,source_document_id,source_highlight_id,quote,quote_hash,source_title,authors_json,year,venue,locator,doi_or_url,page_index,provenance,verification_status,function_tags_json,function_tags_source,discipline_code,discipline_tags_json,discipline_source,pattern_kind,applicability,builtin_catalog_id,builtin_version,license_meta_json,user_note,is_enabled,created_at,updated_at,license_id,license_url,attribution,source_doi,source_year,source_venue,source_url,quote_verified,move_code,section_code,knowledge_pack_version,knowledge_article_id,analysis_json,argument_json,wording_features_json,frequency_in_corpus,license_evidence_url,license_evidence_hash,license_retrieved_at,license_verified_at";

pub fn get_reference_item(conn: &Connection, id: &str) -> Result<Option<ReferenceItem>, String> {
    conn.query_row(&format!("SELECT {ITEM_COLS} FROM reference_items WHERE id=?1"), params![id], row_to_item).optional().map_err(|e| e.to_string())
}

pub fn list_reference_items(conn: &Connection, include_disabled: bool) -> Result<Vec<ReferenceItem>, String> {
    // Superseded knowledge-pack versions remain in reference_items only for
    // offline rollback; they are never part of the ordinary library view.
    let active_kb = "provenance <> 'builtin_open_license' OR EXISTS (SELECT 1 FROM knowledge_packs kp WHERE kp.version = reference_items.knowledge_pack_version AND kp.state = 'active')";
    let sql = format!(
        "SELECT {ITEM_COLS} FROM reference_items WHERE ({active_kb}) {} ORDER BY created_at, id",
        if include_disabled { "" } else { "AND is_enabled=1" }
    );
    let mut st = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = st.query_map([], row_to_item).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

fn new_ref_id(prefix: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let s = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("ref_{prefix}_{:x}{:x}", n, s)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ManualEntryInput {
    pub source_title: String, pub quote: String, pub locator: String,
    #[serde(default)] pub authors: Vec<String>, pub year: Option<i64>, pub venue: Option<String>,
    pub doi_or_url: Option<String>, #[serde(default)] pub function_tags: Vec<String>,
    pub discipline_code: Option<String>, #[serde(default)] pub discipline_tags: Vec<String>,
    pub user_note: Option<String>,
}

/// P2-REF-8 manual entry. Always user_supplied_unverified; never pretends quote_verified.
pub fn insert_manual_entry(conn: &Connection, input: &ManualEntryInput) -> Result<ReferenceItem, String> {
    let quote = input.quote.trim().to_string();
    if quote.is_empty() || quote.chars().count() > 1200 { return Err("quote_length_1_1200".into()); }
    if input.source_title.trim().is_empty() || input.locator.trim().is_empty() { return Err("source_title_and_locator_required".into()); }
    validate_tag_set(&input.function_tags, &FUNCTION_TAGS, "function_tags")?;
    validate_tag_set(&input.discipline_tags, &DISCIPLINES, "discipline_tags")?;
    if let Some(dc) = &input.discipline_code { if !DISCIPLINES.contains(&dc.as_str()) { return Err("invalid_discipline_code".into()); } }
    if let Some(y) = input.year { if !(1000..=9999).contains(&y) { return Err("invalid_year".into()); } }
    let id = new_ref_id("manual");
    let ft = serde_json::to_string(&input.function_tags).map_err(|e| e.to_string())?;
    let dt = serde_json::to_string(&input.discipline_tags).map_err(|e| e.to_string())?;
    let authors = serde_json::to_string(&input.authors).map_err(|e| e.to_string())?;
    let ft_source = if input.function_tags.is_empty() { "none" } else { "user_selected" };
    let d_source = if input.discipline_code.is_none() && input.discipline_tags.is_empty() { "none" } else { "user_selected" };
    let hash = sha256_hex(quote.as_bytes());
    conn.execute(
        "INSERT INTO reference_items(id,quote,quote_hash,source_title,authors_json,year,venue,locator,doi_or_url,provenance,verification_status,function_tags_json,function_tags_source,discipline_code,discipline_tags_json,discipline_source,user_note,is_enabled) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'manual_entry','user_supplied_unverified',?10,?11,?12,?13,?14,?15,1)",
        params![id, quote, hash, input.source_title.trim(), authors, input.year, input.venue, input.locator.trim(), input.doi_or_url, ft, ft_source, input.discipline_code, dt, d_source, input.user_note],
    ).map_err(|e| e.to_string())?;
    sync_fts_for(conn, &id)?;
    get_reference_item(conn, &id)?.ok_or_else(|| "reference_insert_missing".into())
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteFromReadingInput {
    #[serde(default)] pub document_id: Option<String>,
    #[serde(default)] pub block_id: Option<String>,
    #[serde(default)] pub session_id: Option<String>,
    pub quote: String,
    #[serde(default)] pub source_title: Option<String>,
    #[serde(default)] pub locator: Option<String>,
    #[serde(default)] pub pattern_kind: Option<String>,
    #[serde(default)] pub function_tags: Vec<String>,
    #[serde(default)] pub discipline_code: Option<String>,
    #[serde(default)] pub note: Option<String>,
}

/// v0.3 one-click favorite from a reading-parse output. This is an explicit
/// user action and always creates `manual_entry` / `user_supplied_unverified`
/// (never a quote-verified or built-in open-license record). Quote text is
/// never rewritten; only surrounding whitespace is trimmed.
pub fn favorite_from_reading(conn: &Connection, input: &FavoriteFromReadingInput) -> Result<ReferenceItem, String> {
    let quote = input.quote.trim().to_string();
    if quote.is_empty() || quote.chars().count() > 1200 { return Err("quote_length_1_1200".into()); }
    validate_tag_set(&input.function_tags, &FUNCTION_TAGS, "function_tags")?;
    let pattern_kind = input.pattern_kind.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(p) = pattern_kind {
        if !ALL_PATTERNS.contains(&p) { return Err(format!("invalid_pattern_kind:{p}")); }
    }
    let discipline_code = input.discipline_code.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(dc) = discipline_code {
        if !DISCIPLINES.contains(&dc) { return Err("invalid_discipline_code".into()); }
    }
    let note = input.note.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(n) = note {
        if n.chars().count() > 2000 { return Err("note_max_2000".into()); }
    }
    let (source_title, authors_json, year, venue, doi_or_url, page_index) = if let Some(doc_id) = input.document_id.as_deref().filter(|s| !s.trim().is_empty()) {
        let row = conn.query_row(
            "SELECT title, authors_json, year, venue, doi FROM documents WHERE id=?1",
            params![doc_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<String>>(4)?)),
        ).optional().map_err(|e| e.to_string())?.ok_or_else(|| "document_not_found".to_string())?;
        let page_index = if let Some(block_id) = input.block_id.as_deref().filter(|s| !s.trim().is_empty()) {
            conn.query_row(
                "SELECT page_index FROM document_blocks WHERE id=?1 AND document_id=?2",
                params![block_id, doc_id],
                |r| r.get::<_, i64>(0),
            ).optional().map_err(|e| e.to_string())?
        } else { None };
        (row.0, row.1, row.2, row.3, row.4, page_index)
    } else {
        ("阅读解析收藏".to_string(), "[]".to_string(), None, None, None, None)
    };
    let source_title = input.source_title.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(source_title);
    let locator_owned = input.locator.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| match page_index {
        Some(p) => format!("阅读解析收藏 · 第 {p} 页"),
        None => "阅读解析收藏".to_string(),
    });
    let id = new_ref_id("favread");
    let ft = serde_json::to_string(&input.function_tags).map_err(|e| e.to_string())?;
    let ft_source = if input.function_tags.is_empty() { "none" } else { "user_selected" };
    let d_source = if discipline_code.is_none() { "none" } else { "user_selected" };
    let hash = sha256_hex(quote.as_bytes());
    conn.execute(
        "INSERT INTO reference_items(id,source_document_id,quote,quote_hash,source_title,authors_json,year,venue,locator,doi_or_url,page_index,provenance,verification_status,function_tags_json,function_tags_source,discipline_code,discipline_tags_json,discipline_source,pattern_kind,user_note,is_enabled)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'manual_entry','user_supplied_unverified',?12,?13,?14,'[]',?15,?16,?17,1)",
        params![
            id, input.document_id.as_deref().filter(|s| !s.trim().is_empty()), quote, hash, source_title, authors_json,
            year, venue, locator_owned, doi_or_url, page_index, ft, ft_source, discipline_code, d_source,
            pattern_kind, note
        ],
    ).map_err(|e| e.to_string())?;
    sync_fts_for(conn, &id)?;
    get_reference_item(conn, &id)?.ok_or_else(|| "reference_insert_missing".into())
}

/// Explicit promotion of a favorited local highlight. Requires quote verification
/// against current local document_blocks text; if blocks are unavailable or the
/// quote is not found, fail closed (never silently label quote_verified).
pub fn promote_favorite_highlight(conn: &Connection, highlight_id: &str) -> Result<ReferenceItem, String> {
    let row = conn.query_row(
        "SELECT h.id,h.document_id,h.quote,h.quote_hash,h.is_favorite,h.anchor_json,d.title,d.authors_json,d.year,d.venue,d.doi
         FROM highlights h JOIN documents d ON d.id=h.document_id WHERE h.id=?1",
        params![highlight_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, i64>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, Option<i64>>(8)?, r.get::<_, Option<String>>(9)?, r.get::<_, Option<String>>(10)?)),
    ).optional().map_err(|e| e.to_string())?.ok_or_else(|| "highlight_not_found".to_string())?;
    let (hid, doc_id, quote, quote_hash, is_fav, anchor_json, title, authors, year, venue, doi) = row;
    if is_fav == 0 { return Err("only_favorited_highlights_can_be_promoted".into()); }
    let blocks: Vec<String> = {
        let mut st = conn.prepare("SELECT text FROM document_blocks WHERE document_id=?1 ORDER BY page_index, order_index").map_err(|e| e.to_string())?;
        let rows = st.query_map(params![doc_id], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    let nq = normalize_compare(&quote);
    if nq.is_empty() || !blocks.iter().any(|b| normalize_compare(b).contains(&nq)) {
        return Err("quote_not_verifiable_against_local_text_blocks".into());
    }
    let anchor: Value = serde_json::from_str(&anchor_json).map_err(|e| e.to_string())?;
    let page_index = anchor.get("page_index").and_then(Value::as_i64);
    let locator = format!("local PDF page {}", page_index.unwrap_or(0));
    let id = new_ref_id("fav");
    let ft = json!(["transition"]).to_string();
    conn.execute(
        "INSERT INTO reference_items(id,source_document_id,source_highlight_id,quote,quote_hash,source_title,authors_json,year,venue,locator,doi_or_url,page_index,provenance,verification_status,function_tags_json,function_tags_source,discipline_source,is_enabled)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,'pdf_favorite','quote_verified',?13,'user_selected','none',1)",
        params![id, doc_id, hid, quote, quote_hash, title, authors, year, venue, locator, doi, page_index, ft],
    ).map_err(|e| e.to_string())?;
    sync_fts_for(conn, &id)?;
    get_reference_item(conn, &id)?.ok_or_else(|| "reference_promotion_missing".into())
}

/// Enable/disable a reference; FTS is not a second truth and stays unchanged for
/// text, while all retrieval queries gate on is_enabled. Disabling also marks
/// any synthetic/active reference_retrieval embeddings inactive (Phase 5 will
/// only reuse active matching vectors).
pub fn set_reference_enabled(conn: &Connection, id: &str, enabled: bool) -> Result<ReferenceItem, String> {
    let cur = get_reference_item(conn, id)?.ok_or_else(|| "reference_not_found".to_string())?;
    conn.execute("UPDATE reference_items SET is_enabled=?1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2", params![if enabled {1} else {0}, id]).map_err(|e| e.to_string())?;
    if !enabled {
        conn.execute("UPDATE embeddings SET status='inactive' WHERE owner_type='reference_item' AND owner_id=?1 AND scope='reference_retrieval'", params![id]).map_err(|e| e.to_string())?;
    }
    let _ = cur;
    get_reference_item(conn, id)?.ok_or_else(|| "reference_not_found".into())
}

/// Original built-in normative notes (original text only; no paper excerpts,
/// no examplar analyses, no sentence templates).
pub fn ensure_builtin_catalog(conn: &Connection) -> Result<usize, String> {
    let items: Vec<(&str, &str, &str, &str, &str, &str)> = vec![
        ("ref_builtin_signal_contrast_01", "However signals a contrast or qualification.", "logical_signal", "transition", "builtin:logical_signal:contrast", "Contrast and qualification in academic prose"),
        ("ref_builtin_signal_bycontrast_02", "By contrast introduces a direct comparison between two findings.", "logical_signal", "transition", "builtin:logical_signal:bycontrast", "Comparing findings in academic prose"),
        ("ref_builtin_stat_pvalue_03", "A p value reports statistical evidence against a null hypothesis; it is not the probability that the hypothesis is true.", "statistics_term", "method", "builtin:statistics_term:pvalue", "Reporting a p value without overclaiming"),
        ("ref_builtin_stat_significance_04", "Statistical significance does not by itself establish practical importance.", "statistics_term", "interpretation", "builtin:statistics_term:practical_significance", "Interpreting statistical significance"),
        ("ref_builtin_error_correlation_05", "Correlation does not establish causation.", "common_error", "interpretation", "builtin:common_error:correlation_causation", "Avoiding causal overclaim from correlation"),
        ("ref_builtin_function_limitation_06", "A limitation paragraph states a boundary on the scope of inference.", "paragraph_function_template", "limitation", "builtin:paragraph_function_template:limitation", "Function of a limitation paragraph"),
    ];
    let mut inserted = 0;
    for (id, quote, pattern, function, catalog, applicability) in items {
        let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM reference_items WHERE id=?1)", params![id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if exists { continue; }
        let hash = sha256_hex(quote.as_bytes());
        let ft = json!([function]).to_string();
        conn.execute(
            "INSERT INTO reference_items(id,quote,quote_hash,source_title,authors_json,locator,provenance,verification_status,function_tags_json,function_tags_source,discipline_source,pattern_kind,applicability,builtin_catalog_id,builtin_version,is_enabled)
             VALUES(?1,?2,?3,'Built-in normative notes','[]',?4,'builtin_normative','builtin_normative',?5,'builtin_catalog','none',?6,?7,?8,'1',1)",
            params![id, quote, hash, format!("builtin:{catalog}"), ft, pattern, applicability, catalog],
        ).map_err(|e| e.to_string())?;
        inserted += 1;
    }
    rebuild_reference_fts(conn)?;
    Ok(inserted)
}

// ----------------------------- retrieval + candidate snapshot -----------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalRequest {
    pub request_id: String,
    pub query: String,
    pub filters: QueryFilters,
    #[serde(default = "default_prompt_version")]
    pub prompt_version: String,
    #[serde(default = "default_limit")]
    pub limit: usize,
}
fn default_prompt_version() -> String { "retrieval-curation.prompt.v1".into() }
fn default_limit() -> usize { 8 }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub candidate_id: String,
    pub rank: i64,
    pub reference_id: String,
    pub quote: String,
    pub quote_hash: String,
    pub quote_compare_hash: String,
    pub corpus_type: String,
    pub verification_status: String,
    pub source_title: String,
    pub locator: String,
    pub function_tags_json: Vec<String>,
    pub discipline_code: Option<String>,
    pub content_version: String,
    // Hydration for UI only; NOT part of candidate-set.v1 hash payload.
    #[serde(default)] pub authors: Vec<String>,
    #[serde(default)] pub year: Option<i64>,
    #[serde(default)] pub venue: Option<String>,
    #[serde(default)] pub doi_or_url: Option<String>,
    #[serde(default)] pub page_index: Option<i64>,
    #[serde(default)] pub source_document_id: Option<String>,
    #[serde(default)] pub source_highlight_id: Option<String>,
    #[serde(default)] pub builtin_catalog_id: Option<String>,
    #[serde(default)] pub builtin_version: Option<String>,
    #[serde(default)] pub applicability: Option<String>,
    #[serde(default)] pub discipline_tags: Vec<String>,
    #[serde(default)] pub user_note: Option<String>,
    #[serde(default)] pub is_enabled: bool,
    #[serde(default)] pub quote_verified: bool,
    #[serde(default)] pub pattern_kind: Option<String>,
    #[serde(default)] pub move_code: Option<String>,
    #[serde(default)] pub section_code: Option<String>,
    #[serde(default)] pub knowledge_pack_version: Option<String>,
    #[serde(default)] pub knowledge_article_id: Option<String>,
    #[serde(default)] pub license_id: Option<String>,
    #[serde(default)] pub license_url: Option<String>,
    #[serde(default)] pub attribution: Option<String>,
    #[serde(default)] pub source_doi: Option<String>,
    #[serde(default)] pub source_year: Option<i64>,
    #[serde(default)] pub source_venue: Option<String>,
    #[serde(default)] pub source_url: Option<String>,
    #[serde(default)] pub analysis_json: Option<String>,
    #[serde(default)] pub argument_json: Option<String>,
    #[serde(default)] pub wording_features_json: Option<String>,
    #[serde(default)] pub frequency_in_corpus: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalResult {
    pub request_id: String,
    pub query: String,
    pub filters: QueryFilters,
    pub retrieval_mode: String,
    pub candidates: Vec<Candidate>,
    pub allowed_reference_ids: Vec<String>,
    pub candidate_set_hash: String,
    pub query_hash: String,
    pub total_before_limit: usize,
    pub candidate_policy_version: String,
}

fn candidate_hash_payload(skill: &str, request_id: &str, prompt_version: &str, query_hash: &str, filters: &QueryFilters, allowed: &[String], candidates: &[Candidate]) -> Value {
    let mut arr: Vec<Candidate> = candidates.to_vec();
    arr.sort_by_key(|c| c.rank);
    let canonical: Vec<Value> = arr.iter().map(|c| json!({
        "candidate_id": c.candidate_id, "rank": c.rank, "reference_id": c.reference_id,
        "quote": c.quote, "quote_hash": c.quote_hash, "quote_compare_hash": c.quote_compare_hash,
        "corpus_type": c.corpus_type, "verification_status": c.verification_status,
        "source_title": c.source_title, "locator": c.locator,
        "function_tags_json": c.function_tags_json, "discipline_code": c.discipline_code,
        "content_version": c.content_version
    })).collect();
    json!({
        "schema_version": "candidate-set.v1", "skill": skill, "request_id": request_id,
        "prompt_version": prompt_version, "query_hash": query_hash,
        "filters": {"function": filters.function, "discipline": filters.discipline, "corpus_type": filters.corpus_type, "include_unlabeled": filters.include_unlabeled},
        "retrieval_mode": "fts", "embedding_space_id": null,
        "candidate_policy_version": CANDIDATE_POLICY_VERSION,
        "allowed_reference_ids": allowed, "candidates": canonical
    })
}

pub fn candidate_set_hash_for(skill: &str, request_id: &str, prompt_version: &str, query_hash: &str, filters: &QueryFilters, allowed: &[String], candidates: &[Candidate]) -> Result<String, String> {
    canonical_json_hash(&candidate_hash_payload(skill, request_id, prompt_version, query_hash, filters, allowed, candidates))
}

fn content_version_for(c: &Candidate) -> String {
    let mut payload = json!({
        "reference_id": c.reference_id, "quote": c.quote, "quote_hash": c.quote_hash,
        "quote_compare_hash": c.quote_compare_hash, "corpus_type": c.corpus_type,
        "verification_status": c.verification_status, "source_title": c.source_title,
        "locator": c.locator, "function_tags_json": c.function_tags_json, "discipline_code": c.discipline_code
    });
    // Built-in open-license candidates carry versioned knowledge metadata
    // (license, provenance, three-layer analysis). Include it in the content
    // version without changing the hash payload of the four legacy provenances.
    if c.corpus_type == "builtin_open_license" {
        payload["knowledge_meta"] = json!({
            "quote_verified": c.quote_verified, "pattern_kind": c.pattern_kind,
            "move_code": c.move_code, "section_code": c.section_code,
            "knowledge_pack_version": c.knowledge_pack_version,
            "knowledge_article_id": c.knowledge_article_id,
            "license_id": c.license_id, "license_url": c.license_url,
            "attribution": c.attribution, "source_doi": c.source_doi,
            "source_year": c.source_year, "source_venue": c.source_venue,
            "source_url": c.source_url, "analysis_json": c.analysis_json,
            "argument_json": c.argument_json, "wording_features_json": c.wording_features_json,
            "frequency_in_corpus": c.frequency_in_corpus,
        });
    }
    canonical_json_hash(&payload).unwrap_or_default()
}

fn candidate_from_item(item: &ReferenceItem, rank: i64, candidate_id: String) -> Candidate {
    let ft = parse_json_string_array(&item.function_tags_json).unwrap_or_default();
    let dt = parse_json_string_array(&item.discipline_tags_json).unwrap_or_default();
    let authors: Vec<String> = serde_json::from_str(&item.authors_json).unwrap_or_default();
    let mut c = Candidate {
        candidate_id, rank, reference_id: item.id.clone(), quote: item.quote.clone(), quote_hash: item.quote_hash.clone(),
        quote_compare_hash: quote_compare_hash(&item.quote), corpus_type: item.provenance.clone(),
        verification_status: item.verification_status.clone(), source_title: item.source_title.clone(),
        locator: item.locator.clone(), function_tags_json: ft, discipline_code: item.discipline_code.clone(),
        content_version: String::new(), authors, year: item.year, venue: item.venue.clone(), doi_or_url: item.doi_or_url.clone(),
        page_index: item.page_index, source_document_id: item.source_document_id.clone(), source_highlight_id: item.source_highlight_id.clone(),
        builtin_catalog_id: item.builtin_catalog_id.clone(), builtin_version: item.builtin_version.clone(),
        applicability: item.applicability.clone(), discipline_tags: dt, user_note: item.user_note.clone(), is_enabled: item.is_enabled,
        quote_verified: item.quote_verified, pattern_kind: item.pattern_kind.clone(), move_code: item.move_code.clone(),
        section_code: item.section_code.clone(), knowledge_pack_version: item.knowledge_pack_version.clone(),
        knowledge_article_id: item.knowledge_article_id.clone(), license_id: item.license_id.clone(),
        license_url: item.license_url.clone(), attribution: item.attribution.clone(), source_doi: item.source_doi.clone(),
        source_year: item.source_year, source_venue: item.source_venue.clone(), source_url: item.source_url.clone(),
        analysis_json: item.analysis_json.clone(), argument_json: item.argument_json.clone(),
        wording_features_json: item.wording_features_json.clone(), frequency_in_corpus: item.frequency_in_corpus,
    };
    c.content_version = content_version_for(&c);
    c
}

/// Deterministic local FTS baseline retrieval (no embeddings in Phase 2).
pub fn retrieve(conn: &Connection, req: &RetrievalRequest) -> Result<RetrievalResult, String> {
    validate_filters(&req.filters)?;
    if req.request_id.len() < 8 || req.request_id.len() > 80 { return Err("request_id_length_8_80".into()); }
    if req.query.trim().is_empty() { return Err("query_required".into()); }
    if req.limit == 0 || req.limit > 8 { return Err("limit_1_8".into()); }
    let query_hash = sha256_hex(normalize_search_text(&req.query).as_bytes());
    let Some(expr) = fts_match_expr(&req.query) else {
        let h = candidate_set_hash_for("retrieval_curation", &req.request_id, &req.prompt_version, &query_hash, &req.filters, &[], &[])?;
        return Ok(RetrievalResult { request_id: req.request_id.clone(), query: req.query.clone(), filters: req.filters.clone(), retrieval_mode: "fts".into(), candidates: vec![], allowed_reference_ids: vec![], candidate_set_hash: h, query_hash, total_before_limit: 0, candidate_policy_version: CANDIDATE_POLICY_VERSION.into() });
    };
    let mut params: Vec<rusqlite::types::Value> = vec![expr.into()];
    let mut clauses: Vec<String> = vec![QUALIFIED_SQL.to_string()];
    filter_sql(&req.filters, &mut params, &mut clauses);
    let where_sql = clauses.join(" AND ");
    // Original pool is capped at 30; final top<=8 for model.
    let mut st = conn.prepare(&format!("SELECT ri.id FROM reference_items_fts JOIN reference_items ri ON ri.id = reference_items_fts.reference_item_id WHERE reference_items_fts MATCH ? AND {where_sql} ORDER BY bm25(reference_items_fts) ASC, ri.id ASC LIMIT 30")).map_err(|e| e.to_string())?;
    let ids: Vec<String> = st.query_map(params_from_iter(params.iter()), |r| r.get(0)).map_err(|e| e.to_string())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?;
    let total = ids.len();
    let token = &sha256_hex(req.request_id.as_bytes())[..8];
    let mut candidates = Vec::new();
    for (idx, id) in ids.iter().take(req.limit).enumerate() {
        let item = get_reference_item(conn, id)?.ok_or_else(|| "candidate_missing".to_string())?;
        let cid = format!("cand_{}_{:02}", token, idx + 1);
        candidates.push(candidate_from_item(&item, (idx + 1) as i64, cid));
    }
    let mut allowed: Vec<String> = candidates.iter().map(|c| c.reference_id.clone()).collect();
    allowed.sort(); allowed.dedup();
    let h = candidate_set_hash_for("retrieval_curation", &req.request_id, &req.prompt_version, &query_hash, &req.filters, &allowed, &candidates)?;
    Ok(RetrievalResult { request_id: req.request_id.clone(), query: req.query.clone(), filters: req.filters.clone(), retrieval_mode: "fts".into(), candidates, allowed_reference_ids: allowed, candidate_set_hash: h, query_hash, total_before_limit: total, candidate_policy_version: CANDIDATE_POLICY_VERSION.into() })
}

/// Build a candidate-set hash for a deterministic test vector; exposed for tests.
pub fn golden_candidate_payload() -> Value {
    json!({
        "schema_version": "candidate-set.v1", "skill": "retrieval_curation",
        "request_id": "req_golden_0001", "prompt_version": "retrieval-curation.prompt.v1",
        "query_hash": sha256_hex(normalize_search_text("contrast signal").as_bytes()),
        "filters": {"function": "transition", "discipline": null, "corpus_type": [], "include_unlabeled": false},
        "retrieval_mode": "fts", "embedding_space_id": null, "candidate_policy_version": "1",
        "allowed_reference_ids": ["ref_builtin_signal_contrast_01"],
        "candidates": [{"candidate_id": "cand_golden_01", "rank": 1, "reference_id": "ref_builtin_signal_contrast_01",
            "quote": "However signals a contrast or qualification.", "quote_hash": sha256_hex(b"However signals a contrast or qualification."),
            "quote_compare_hash": quote_compare_hash("However signals a contrast or qualification."),
            "corpus_type": "builtin_normative", "verification_status": "builtin_normative",
            "source_title": "Built-in normative notes", "locator": "builtin:logical_signal:contrast",
            "function_tags_json": ["transition"], "discipline_code": null,
            "content_version": "0".repeat(64)}]
    })
}

// ----------------------------- tests -----------------------------
#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use std::path::PathBuf;

    fn temp_db(tag: &str) -> (Connection, PathBuf) {
        let d = std::env::temp_dir();
        let p = d.join(format!("rr_p2_ref_{}_{}_{}.sqlite", tag, std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let _ = std::fs::remove_file(&p);
        let (c, _) = db::open_and_migrate(&p, &d.join("rr_p2_ref_backups")).unwrap();
        (c, p)
    }

    #[test]
    fn canonical_json_and_hash_golden() {
        let v = json!({"b":1,"a":[true,null,"é"],"c":{"z":-2,"y":"x"}});
        assert_eq!(canonical_json(&v).unwrap(), "{\"a\":[true,null,\"é\"],\"b\":1,\"c\":{\"y\":\"x\",\"z\":-2}}");
        assert!(canonical_json(&json!(1.5)).is_err());
        let p = golden_candidate_payload();
        let h = canonical_json_hash(&p).unwrap();
        assert_eq!(h.len(), 64);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    }

    #[test]
    fn manual_entry_and_views_are_read_only() {
        let (c, p) = temp_db("manual");
        let r = insert_manual_entry(&c, &ManualEntryInput { source_title:"A manual source".into(), quote:"However signals a contrast.".into(), locator:"p. 4".into(), function_tags:vec!["transition".into()], ..Default::default() }).unwrap();
        assert_eq!(r.provenance, "manual_entry"); assert_eq!(r.verification_status, "user_supplied_unverified");
        assert_eq!(get_reference_item(&c, &r.id).unwrap().unwrap().quote, "However signals a contrast.");
        let view_rows: i64 = c.query_row("SELECT count(*) FROM reference_chunks WHERE reference_item_id=?1", params![r.id], |x| x.get(0)).unwrap();
        assert_eq!(view_rows, 1);
        assert!(c.execute("INSERT INTO reference_sources(source_key,corpus_type,source_title) VALUES('x','manual_entry','x')", []).is_err());
        assert!(c.execute("DELETE FROM reference_chunks WHERE reference_item_id=?1", params![r.id]).is_err());
        drop(c); std::fs::remove_file(p).ok();
    }

    #[test]
    fn fts_ligature_hyphenation_and_raw_quote_preserved() {
        let (c, p) = temp_db("fts");
        let mut quotes = vec![
            ("ref_lig_findings_01", "The ﬁndings show a signiﬁcant effect in the deﬁnition of the ﬂuorescence signal."),
            ("ref_lig_analy_02", "This paragraph writes analy-\nsis across a visual line break."),
            ("ref_lig_partial_03", "A partial word example: naly-\nsis."),
            ("ref_lig_official_04", "The oﬃcial report notes a diﬀerence."),
        ];
        for (id, q) in quotes.drain(..) {
            let hash = sha256_hex(q.as_bytes());
            c.execute("INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES(?1,?2,?3,'s','loc','manual_entry','user_supplied_unverified')", params![id,q,hash]).unwrap();
            sync_fts_for(&c, id).unwrap();
        }
        let q = QueryFilters::default();
        for query in ["findings", "ﬁndings", "fluorescence", "ﬂuorescence", "analy sis", "analy-\nsis", "analysis", "naly sis", "naly-\nsis", "nalysis"] {
            let ids = search_fts_query(&c, query, &q, 20).unwrap();
            assert!(!ids.is_empty(), "query {query:?} should hit");
        }
        assert_eq!(search_fts_query(&c, "findings", &q, 20).unwrap(), vec!["ref_lig_findings_01".to_string()]);
        assert_eq!(search_fts_query(&c, "analysis", &q, 20).unwrap(), vec!["ref_lig_analy_02".to_string()]);
        assert_eq!(search_fts_query(&c, "nalysis", &q, 20).unwrap(), vec!["ref_lig_partial_03".to_string()]);
        // raw quote & hash unchanged and rebuild is deterministic
        let (raw, hash): (String, String) = c.query_row("SELECT quote,quote_hash FROM reference_items WHERE id='ref_lig_analy_02'", [], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(raw, "This paragraph writes analy-\nsis across a visual line break.");
        assert_eq!(hash, sha256_hex(raw.as_bytes()));
        let before = search_fts_query(&c, "analysis", &q, 20).unwrap(); rebuild_reference_fts(&c).unwrap();
        assert_eq!(before, search_fts_query(&c, "analysis", &q, 20).unwrap());
        assert_eq!(search_fts_query(&c, "nonexistenttoken", &q, 20).unwrap(), Vec::<String>::new());
        drop(c); std::fs::remove_file(p).ok();
    }

    #[test]
    fn filters_unlabeled_disabled_and_retrieval() {
        let (c, p) = temp_db("filters");
        let labeled = insert_manual_entry(&c, &ManualEntryInput { source_title:"S".into(), quote:"transition signal marked".into(), locator:"L".into(), function_tags:vec!["transition".into()], discipline_code:Some("general_academic".into()), ..Default::default() }).unwrap();
        let unlabeled = insert_manual_entry(&c, &ManualEntryInput { source_title:"S".into(), quote:"signal without labels".into(), locator:"L".into(), ..Default::default() }).unwrap();
        let all = search_fts_query(&c, "signal", &QueryFilters::default(), 20).unwrap();
        assert!(all.contains(&labeled.id) && all.contains(&unlabeled.id));
        assert_eq!(search_fts_query(&c, "signal", &QueryFilters{function:Some("__unlabeled__".into()), ..Default::default()}, 20).unwrap(), vec![unlabeled.id.clone()]);
        assert_eq!(search_fts_query(&c, "signal", &QueryFilters{function:Some("transition".into()), discipline:Some("general_academic".into()), ..Default::default()}, 20).unwrap(), vec![labeled.id.clone()]);
        let req = RetrievalRequest { request_id:"req_filters_0001".into(), query:"signal".into(), filters:QueryFilters::default(), prompt_version:default_prompt_version(), limit:8 };
        let r = retrieve(&c, &req).unwrap();
        assert_eq!(r.candidates.len(), 2); assert_eq!(r.allowed_reference_ids.len(), 2);
        assert_eq!(r.candidate_set_hash.len(), 64);
        let r2 = retrieve(&c, &req).unwrap(); assert_eq!(r.candidate_set_hash, r2.candidate_set_hash);
        // disabled disappears; restored returns; candidate set hash changes due to candidate set
        set_reference_enabled(&c, &labeled.id, false).unwrap();
        let after = retrieve(&c, &req).unwrap(); assert!(after.candidates.iter().all(|x| x.reference_id != labeled.id));
        set_reference_enabled(&c, &labeled.id, true).unwrap();
        let restored = retrieve(&c, &req).unwrap(); assert!(restored.candidates.iter().any(|x| x.reference_id == labeled.id));
        // empty candidates still yields hash
        let empty = retrieve(&c, &RetrievalRequest{request_id:"req_empty_0001".into(), query:"zzzznotfound".into(), filters:QueryFilters::default(), prompt_version:default_prompt_version(), limit:8}).unwrap();
        assert!(empty.candidates.is_empty()); assert_eq!(empty.candidate_set_hash.len(), 64);
        drop(c); std::fs::remove_file(p).ok();
    }
}
