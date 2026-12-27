//! v0.3 built-in biomedical open-license knowledge pack.
//!
//! A knowledge pack is **data**, not a Skill. Validated excerpts are stored in
//! `reference_items` (the single candidate/text truth) with provenance
//! `builtin_open_license` / verification `builtin_open_license_verified`.
//! `knowledge_packs` + `knowledge_pack_imports` hold only version metadata and
//! audit records. Old pack rows stay in `reference_items` while superseded, so
//! rollback is an offline state flip and never re-downloads or rewrites text.
//!
//! Network access happens only from the explicit `check_update` / `apply_update`
//! commands (never on startup or in the background). The bundled pack is read
//! from files compiled into the executable via `include_str!`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Duration;

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::reference::{self, sha256_hex, ReferenceItem, FUNCTION_TAGS, ITEM_COLS};

pub const BUNDLED_PACK_VERSION: &str = "biomed-open-v1.0.0";
const PACK_SCHEMA_VERSION: &str = "knowledge-pack.v1";
const REQUIRED_FILES: [&str; 3] = ["items.jsonl", "sources.jsonl", "LICENSES.md"];

const BUNDLED_MANIFEST_JSON: &str = include_str!("../resources/knowledge/biomed-open-v1.0.0/manifest.json");
const BUNDLED_ITEMS_JSONL: &str = include_str!("../resources/knowledge/biomed-open-v1.0.0/items.jsonl");
const BUNDLED_SOURCES_JSONL: &str = include_str!("../resources/knowledge/biomed-open-v1.0.0/sources.jsonl");
const BUNDLED_LICENSES_MD: &str = include_str!("../resources/knowledge/biomed-open-v1.0.0/LICENSES.md");

const TARGET_INITIAL_ARTICLES: u64 = 20;
const TARGET_INITIAL_ITEMS: u64 = 80;
const TARGET_ARTICLES: u64 = 60;
const TARGET_ITEMS: u64 = 200;
const MAX_ARTICLES: usize = 120;
const MAX_ITEMS: usize = 400;

const PACK_DISCIPLINES: [&str; 4] = [
    "oncology_immunology",
    "biomedicine",
    "clinical_medicine",
    "public_health_epidemiology",
];
const PACK_MOVE_CODES: [&str; 12] = ["B1", "B2", "B3", "M1", "M2", "R1", "R2", "D1", "D2", "D3", "D4", "T1"];
const PACK_SECTION_CODES: [&str; 6] = ["abstract", "introduction", "methods", "results", "discussion", "conclusion"];
const PACK_PATTERNS: [&str; 2] = ["exemplar_analysis", "sentence_template"];
const ALLOWED_LICENSES: [&str; 3] = ["CC-BY-4.0", "CC-BY-3.0", "CC0-1.0"];

const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_ITEMS_BYTES: usize = 24 * 1024 * 1024;
const MAX_SOURCES_BYTES: usize = 8 * 1024 * 1024;
const MAX_LICENSES_BYTES: usize = 2 * 1024 * 1024;
const FETCH_TIMEOUT_SECS: u64 = 30;

fn invalid(message: impl Into<String>) -> String {
    format!("knowledge_pack_invalid: {}", message.into())
}

fn is_lower_hex_64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn safe_version(value: &str) -> bool {
    let v = value.trim();
    !v.is_empty()
        && v.len() <= 64
        && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
        && !v.starts_with('.')
        && !v.contains("..")
}

fn valid_ref_id(id: &str) -> bool {
    id.starts_with("ref_")
        && (12..=68).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn license_url_matches(license_id: &str, url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    let allowed_scheme = lower.starts_with("https://creativecommons.org/")
        || lower.starts_with("http://creativecommons.org/");
    if !allowed_scheme {
        return false;
    }
    if lower.contains("by-nc") || lower.contains("by-nd") || lower.contains("by-sa")
        || lower.contains("noncommercial") || lower.contains("noderivatives") || lower.contains("sharealike")
    {
        return false;
    }
    match license_id {
        "CC-BY-4.0" => lower.contains("creativecommons.org/licenses/by/4.0"),
        "CC-BY-3.0" => lower.contains("creativecommons.org/licenses/by/3.0"),
        "CC0-1.0" => lower.contains("creativecommons.org/publicdomain/zero/1.0"),
        _ => false,
    }
}

fn validate_license_pair(license_id: &str, license_url: &str, ctx: &str) -> Result<(), String> {
    if !ALLOWED_LICENSES.contains(&license_id) {
        return Err(invalid(format!("{ctx}: license_id_not_allowed:{license_id}")));
    }
    if !license_url_matches(license_id, license_url) {
        return Err(invalid(format!("{ctx}: license_url_does_not_match_allowed_license")));
    }
    Ok(())
}

fn check_nonempty(value: &str, ctx: &str, field: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(invalid(format!("{ctx}: {field}_required")));
    }
    Ok(())
}

fn check_sha(value: &str, ctx: &str, field: &str) -> Result<(), String> {
    if !is_lower_hex_64(value.trim()) {
        return Err(invalid(format!("{ctx}: {field}_must_be_64_lower_hex")));
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct ManifestFile {
    #[serde(default)]
    path: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    bytes: u64,
    #[serde(default)]
    role: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
struct ManifestCounts {
    #[serde(default)]
    articles: u64,
    #[serde(default)]
    items: u64,
    #[serde(default)]
    by_discipline: Option<BTreeMap<String, u64>>,
    #[serde(default)]
    by_pattern_kind: Option<BTreeMap<String, u64>>,
}

#[derive(Debug, Clone, Deserialize)]
struct Manifest {
    #[serde(default)]
    schema_version: String,
    #[serde(default)]
    knowledge_pack_version: String,
    #[serde(default)]
    generated_at: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    counts: Option<ManifestCounts>,
    #[serde(default)]
    files: Vec<ManifestFile>,
    #[serde(default)]
    license_summary: Option<Value>,
    #[serde(default)]
    coverage: Option<Value>,
    #[serde(default)]
    move_labels: Option<Value>,
    #[serde(default)]
    item_ids: Option<Vec<String>>,
    #[serde(default)]
    pack_version: Option<String>,
    #[serde(default)]
    articles_count: Option<u64>,
    #[serde(default)]
    items_count: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
struct LicenseNested {
    #[serde(default)]
    license_id: String,
    #[serde(default)]
    license_url: String,
    #[serde(default)]
    attribution: String,
    #[serde(default)]
    evidence_url: String,
    #[serde(default)]
    evidence_sha256: String,
    #[serde(default)]
    evidence_type: String,
    #[serde(default)]
    retrieved_at: String,
    #[serde(default)]
    verified_article_level: bool,
    #[serde(default)]
    modifications: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct PackItem {
    #[serde(default)]
    id: String,
    #[serde(default)]
    knowledge_pack_version: String,
    #[serde(default)]
    builtin_catalog_id: String,
    #[serde(default)]
    quote: String,
    #[serde(default)]
    quote_hash: String,
    #[serde(default)]
    quote_sha256: String,
    #[serde(default)]
    source_title: String,
    #[serde(default)]
    authors: Vec<String>,
    #[serde(default)]
    source_year: Option<i64>,
    #[serde(default)]
    source_venue: String,
    #[serde(default)]
    source_doi: String,
    #[serde(default)]
    doi_or_url: String,
    #[serde(default)]
    locator: String,
    #[serde(default)]
    section_code: String,
    #[serde(default)]
    move_code: String,
    #[serde(default)]
    function_tags: Vec<String>,
    #[serde(default)]
    discipline_code: String,
    #[serde(default)]
    pattern_kind: String,
    #[serde(default)]
    applicability: String,
    #[serde(default)]
    frequency_in_corpus: Option<i64>,
    #[serde(default)]
    wording_features: Value,
    #[serde(default)]
    analysis: Value,
    #[serde(default)]
    analysis_json: Option<Value>,
    #[serde(default)]
    argument_json: Option<Value>,
    #[serde(default)]
    license: Option<LicenseNested>,
    #[serde(default)]
    quote_verified: Option<bool>,
    #[serde(default)]
    article_id: String,
    #[serde(default)]
    verified_at: String,
    #[serde(default)]
    source_url: String,
    #[serde(default)]
    license_id: String,
    #[serde(default)]
    license_url: String,
    #[serde(default)]
    attribution: String,
    #[serde(default)]
    license_evidence_url: String,
    #[serde(default)]
    license_evidence_hash: String,
    #[serde(default)]
    retrieved_at: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct SourceRow {
    #[serde(default)]
    article_key: String,
    #[serde(default)]
    article_id: String,
    #[serde(default)]
    source_title: String,
    #[serde(default)]
    authors: Vec<String>,
    #[serde(default)]
    source_year: Option<i64>,
    #[serde(default)]
    source_venue: String,
    #[serde(default)]
    source_doi: String,
    #[serde(default)]
    doi_or_url: String,
    #[serde(default)]
    source_url: String,
    #[serde(default)]
    discipline_code: String,
    #[serde(default)]
    license_id: String,
    #[serde(default)]
    license_url: String,
    #[serde(default)]
    attribution: String,
    #[serde(default, alias = "license_evidence_url")]
    evidence_url: String,
    #[serde(default, alias = "license_evidence_hash")]
    evidence_sha256: String,
    #[serde(default)]
    retrieved_at: String,
    #[serde(default)]
    imrad_verified: Option<bool>,
    #[serde(default)]
    item_count: Option<u64>,
    #[serde(default)]
    qualification: Option<Value>,
}

struct ValidatedPack {
    manifest: Manifest,
    manifest_raw: String,
    manifest_sha256: String,
    manifest_value: Value,
    items: Vec<PackItem>,
    sources: Vec<SourceRow>,
}

#[derive(Debug, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeItemFilter {
    #[serde(default)]
    pub discipline: Option<String>,
    #[serde(default)]
    pub move_code: Option<String>,
    #[serde(default)]
    pub pattern_kind: Option<String>,
    #[serde(default)]
    pub section_code: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub include_disabled: Option<bool>,
}

fn validate_manifest_header(manifest: &Manifest) -> Result<(), String> {
    if manifest.schema_version.trim() != PACK_SCHEMA_VERSION {
        return Err(invalid(format!("unsupported_schema_version:{}", manifest.schema_version)));
    }
    if !safe_version(&manifest.knowledge_pack_version) {
        return Err(invalid("invalid_knowledge_pack_version"));
    }
    if let Some(alias) = &manifest.pack_version {
        if alias != &manifest.knowledge_pack_version {
            return Err(invalid("pack_version_alias_mismatch"));
        }
    }
    if manifest.generated_at.trim().is_empty() {
        return Err(invalid("generated_at_required"));
    }
    let counts = manifest.counts.as_ref().ok_or_else(|| invalid("manifest_counts_required"))?;
    if let Some(alias) = manifest.articles_count {
        if alias != counts.articles {
            return Err(invalid("articles_count_alias_mismatch"));
        }
    }
    if let Some(alias) = manifest.items_count {
        if alias != counts.items {
            return Err(invalid("items_count_alias_mismatch"));
        }
    }
    if manifest.files.len() != REQUIRED_FILES.len() {
        return Err(invalid("manifest_must_list_exactly_items_sources_licenses"));
    }
    let mut seen = BTreeSet::new();
    for file in &manifest.files {
        if file.path.is_empty()
            || file.path.contains('/')
            || file.path.contains('\\')
            || file.path.contains("..")
            || !REQUIRED_FILES.contains(&file.path.as_str())
        {
            return Err(invalid(format!("unexpected_manifest_file:{}", file.path)));
        }
        if !seen.insert(file.path.clone()) {
            return Err(invalid(format!("duplicate_manifest_file:{}", file.path)));
        }
        check_sha(&file.sha256, &format!("manifest_file[{}]", file.path), "sha256")?;
        if file.bytes == 0 {
            return Err(invalid(format!("manifest_file[{}]: bytes_must_be_positive", file.path)));
        }
    }
    for required in REQUIRED_FILES {
        if !seen.contains(required) {
            return Err(invalid(format!("manifest_file_missing:{required}")));
        }
    }
    Ok(())
}

fn parse_manifest(manifest_bytes: &[u8]) -> Result<(Manifest, Value), String> {
    let raw = std::str::from_utf8(manifest_bytes).map_err(|_| invalid("manifest_not_utf8"))?;
    let value: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| invalid(format!("manifest_not_json:{e}")))?;
    let manifest: Manifest =
        serde_json::from_value(value.clone()).map_err(|e| invalid(format!("manifest_schema:{e}")))?;
    validate_manifest_header(&manifest)?;
    Ok((manifest, value))
}

fn parse_jsonl<T: for<'de> Deserialize<'de>>(bytes: &[u8], label: &str) -> Result<Vec<T>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| invalid(format!("{label}_not_utf8")))?;
    let mut out = Vec::new();
    for (line_index, raw_line) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        let value: T = serde_json::from_str(line)
            .map_err(|e| invalid(format!("{label}_line_{}_not_json:{e}", line_index + 1)))?;
        out.push(value);
    }
    Ok(out)
}

fn collect_strings(value: &Value, key: &str) -> Option<Vec<String>> {
    value.get(key)?.as_array()?.iter().map(|v| v.as_str().map(str::to_string)).collect()
}

fn merged_analysis(item: &PackItem) -> Result<Value, String> {
    let mut base = if item.analysis.is_object() {
        item.analysis.clone()
    } else {
        Map::new().into()
    };
    let map = base.as_object_mut().ok_or_else(|| invalid("analysis_must_be_object"))?;
    if let Some(overlay) = &item.analysis_json {
        let overlay_obj = overlay.as_object().ok_or_else(|| invalid("analysis_json_must_be_object"))?;
        for (k, v) in overlay_obj {
            map.insert(k.clone(), v.clone());
        }
    }
    if !map.contains_key("template") {
        map.insert("template".into(), Value::String(String::new()));
    }
    for key in ["architecture", "wording", "expression"] {
        let text = map.get(key).and_then(Value::as_str).unwrap_or("");
        if text.trim().is_empty() {
            return Err(invalid(format!("analysis_{key}_required")));
        }
    }
    if let Some(t) = map.get("template") {
        if !t.is_string() {
            return Err(invalid("analysis_template_must_be_string"));
        }
    }
    Ok(base)
}

fn validate_sources(sources: &[SourceRow]) -> Result<HashMap<String, usize>, String> {
    if sources.is_empty() {
        return Err(invalid("sources_empty"));
    }
    if sources.len() > MAX_ARTICLES {
        return Err(invalid(format!("too_many_articles:{}", sources.len())));
    }
    let mut by_key: HashMap<String, usize> = HashMap::new();
    let mut dois: HashSet<String> = HashSet::new();
    for (index, source) in sources.iter().enumerate() {
        let ctx = format!("source[{index}]");
        let key = if !source.article_key.trim().is_empty() {
            source.article_key.trim()
        } else {
            source.article_id.trim()
        };
        if key.is_empty() {
            return Err(invalid(format!("{ctx}: article_key_required")));
        }
        if !source.article_id.trim().is_empty() && source.article_id.trim() != key {
            return Err(invalid(format!("{ctx}: article_id_differs_from_article_key")));
        }
        if by_key.insert(key.to_string(), index).is_some() {
            return Err(invalid(format!("{ctx}: duplicate_article_key:{key}")));
        }
        if !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return Err(invalid(format!("{ctx}: unsafe_article_key")));
        }
        check_nonempty(&source.source_title, &ctx, "source_title")?;
        check_nonempty(&source.source_venue, &ctx, "source_venue")?;
        check_nonempty(&source.source_doi, &ctx, "source_doi")?;
        check_nonempty(&source.attribution, &ctx, "attribution")?;
        check_nonempty(&source.evidence_url, &ctx, "evidence_url")?;
        check_nonempty(&source.retrieved_at, &ctx, "retrieved_at")?;
        if !dois.insert(source.source_doi.trim().to_ascii_lowercase()) {
            return Err(invalid(format!("{ctx}: duplicate_source_doi")));
        }
        if source.authors.is_empty() || source.authors.iter().any(|a| a.trim().is_empty()) {
            return Err(invalid(format!("{ctx}: authors_required")));
        }
        match source.source_year {
            Some(year) if (1000..=9999).contains(&year) => {}
            _ => return Err(invalid(format!("{ctx}: source_year_required"))),
        }
        if !PACK_DISCIPLINES.contains(&source.discipline_code.as_str()) {
            return Err(invalid(format!("{ctx}: discipline_not_allowed:{}", source.discipline_code)));
        }
        validate_license_pair(source.license_id.trim(), source.license_url.trim(), &ctx)?;
        check_sha(&source.evidence_sha256, &ctx, "evidence_sha256")?;
        if source.imrad_verified != Some(true) {
            return Err(invalid(format!("{ctx}: imrad_verified_must_be_true")));
        }
        let qualification = source
            .qualification
            .as_ref()
            .and_then(Value::as_object)
            .ok_or_else(|| invalid(format!("{ctx}: qualification_required")))?;
        let jcr = qualification.get("jcr_independently_verified").and_then(Value::as_bool);
        if jcr != Some(false) {
            return Err(invalid(format!("{ctx}: jcr_independently_verified_must_be_false")));
        }
        let method = qualification.get("journal_tier_method").and_then(Value::as_str).unwrap_or("");
        if method.trim().is_empty() {
            return Err(invalid(format!("{ctx}: journal_tier_method_required")));
        }
        let tier = qualification.get("journal_tier").and_then(Value::as_str).unwrap_or("");
        if tier.trim().is_empty() {
            return Err(invalid(format!("{ctx}: journal_tier_required")));
        }
        if let Some(count) = source.item_count {
            if count == 0 {
                return Err(invalid(format!("{ctx}: item_count_must_be_positive")));
            }
        }
    }
    Ok(by_key)
}

fn validate_contents(
    manifest: &Manifest,
    items: &[PackItem],
    sources: &[SourceRow],
) -> Result<(), String> {
    let by_key = validate_sources(sources)?;
    let counts = manifest.counts.as_ref().ok_or_else(|| invalid("manifest_counts_required"))?;
    if counts.articles as usize != sources.len() {
        return Err(invalid(format!(
            "manifest_article_count_mismatch:{}!={}",
            counts.articles,
            sources.len()
        )));
    }
    if counts.items as usize != items.len() {
        return Err(invalid(format!(
            "manifest_item_count_mismatch:{}!={}",
            counts.items,
            items.len()
        )));
    }
    if items.len() < TARGET_INITIAL_ITEMS as usize || items.len() > MAX_ITEMS {
        return Err(invalid(format!("item_count_outside_initial_gate:{}", items.len())));
    }
    if sources.len() < TARGET_INITIAL_ARTICLES as usize || sources.len() > MAX_ARTICLES {
        return Err(invalid(format!("article_count_outside_initial_gate:{}", sources.len())));
    }

    let mut id_set: HashSet<String> = HashSet::new();
    let mut catalog_set: HashSet<String> = HashSet::new();
    let mut doi_quote_set: HashSet<(String, String)> = HashSet::new();
    let mut item_by_article: HashMap<String, u64> = HashMap::new();
    let mut move_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut disc_item_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut disc_article_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut pattern_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut source_seen: HashSet<String> = HashSet::new();

    for (index, item) in items.iter().enumerate() {
        let ctx = format!("item[{index}]");
        if !valid_ref_id(item.id.trim()) {
            return Err(invalid(format!("{ctx}: invalid_ref_id")));
        }
        if !id_set.insert(item.id.clone()) {
            return Err(invalid(format!("{ctx}: duplicate_ref_id:{}", item.id)));
        }
        if item.knowledge_pack_version.trim() != manifest.knowledge_pack_version.trim() {
            return Err(invalid(format!("{ctx}: knowledge_pack_version_mismatch")));
        }
        check_nonempty(&item.builtin_catalog_id, &ctx, "builtin_catalog_id")?;
        if !catalog_set.insert(item.builtin_catalog_id.trim().to_string()) {
            return Err(invalid(format!("{ctx}: duplicate_builtin_catalog_id")));
        }
        let quote = &item.quote;
        let quote_char_count = quote.chars().count();
        if quote_char_count == 0 || quote_char_count > 1200 || quote.trim().is_empty() {
            return Err(invalid(format!("{ctx}: quote_length_1_1200")));
        }
        let qhash = sha256_hex(quote.as_bytes());
        if item.quote_hash.trim() != qhash {
            return Err(invalid(format!("{ctx}: quote_hash_mismatch")));
        }
        if !item.quote_sha256.trim().is_empty() && item.quote_sha256.trim() != qhash {
            return Err(invalid(format!("{ctx}: quote_sha256_mismatch")));
        }
        let article_key = item.article_id.trim();
        let Some(source_index) = by_key.get(article_key) else {
            return Err(invalid(format!("{ctx}: unknown_article_id:{article_key}")));
        };
        let source = &sources[*source_index];
        let doi = source.source_doi.trim();
        if item.source_doi.trim().is_empty()
            || !item.source_doi.trim().eq_ignore_ascii_case(doi)
        {
            return Err(invalid(format!("{ctx}: source_doi_mismatch_with_article")));
        }
        if item.source_title.trim() != source.source_title.trim() {
            return Err(invalid(format!("{ctx}: source_title_mismatch_with_article")));
        }
        if item.source_venue.trim() != source.source_venue.trim() {
            return Err(invalid(format!("{ctx}: source_venue_mismatch_with_article")));
        }
        if item.source_year != source.source_year {
            return Err(invalid(format!("{ctx}: source_year_mismatch_with_article")));
        }
        if item.authors.is_empty() || item.authors.iter().any(|a| a.trim().is_empty()) {
            return Err(invalid(format!("{ctx}: authors_required")));
        }
        if item.authors != source.authors {
            return Err(invalid(format!("{ctx}: authors_mismatch_with_article")));
        }
        if item.discipline_code.trim() != source.discipline_code.trim() {
            return Err(invalid(format!("{ctx}: discipline_mismatch_with_article")));
        }
        if !PACK_DISCIPLINES.contains(&item.discipline_code.as_str()) {
            return Err(invalid(format!("{ctx}: discipline_not_allowed")));
        }
        if !PACK_MOVE_CODES.contains(&item.move_code.as_str()) {
            return Err(invalid(format!("{ctx}: move_code_not_allowed:{}", item.move_code)));
        }
        if !PACK_SECTION_CODES.contains(&item.section_code.as_str()) {
            return Err(invalid(format!("{ctx}: section_code_not_allowed:{}", item.section_code)));
        }
        if !PACK_PATTERNS.contains(&item.pattern_kind.as_str()) {
            return Err(invalid(format!("{ctx}: pattern_kind_not_allowed:{}", item.pattern_kind)));
        }
        check_nonempty(&item.locator, &ctx, "locator")?;
        check_nonempty(&item.applicability, &ctx, "applicability")?;
        check_nonempty(&item.doi_or_url, &ctx, "doi_or_url")?;
        check_nonempty(&item.source_url, &ctx, "source_url")?;
        if item.quote_verified != Some(true) {
            return Err(invalid(format!("{ctx}: quote_verified_must_be_true")));
        }
        let mut seen_tags: HashSet<&str> = HashSet::new();
        for tag in &item.function_tags {
            if !FUNCTION_TAGS.contains(&tag.as_str()) {
                return Err(invalid(format!("{ctx}: function_tag_not_allowed:{tag}")));
            }
            if !seen_tags.insert(tag.as_str()) {
                return Err(invalid(format!("{ctx}: duplicate_function_tag:{tag}")));
            }
        }
        let frequency = item.frequency_in_corpus.ok_or_else(|| invalid(format!("{ctx}: frequency_in_corpus_required")))?;
        if frequency < 1 {
            return Err(invalid(format!("{ctx}: frequency_in_corpus_must_be_positive")));
        }

        // Wording features are structured data for the three-layer reader.
        let wf = item.wording_features.as_object().ok_or_else(|| invalid(format!("{ctx}: wording_features_must_be_object")))?;
        for key in ["signals", "hedges"] {
            if collect_strings(&item.wording_features, key).is_none() {
                return Err(invalid(format!("{ctx}: wording_features_{key}_must_be_string_array")));
            }
        }
        if !wf.get("stance").map(Value::is_string).unwrap_or(false) {
            return Err(invalid(format!("{ctx}: wording_features_stance_must_be_string")));
        }
        let _analysis = merged_analysis(item).map_err(|e| format!("{ctx}: {e}"))?;
        let argument = item.argument_json.as_ref().and_then(Value::as_object)
            .ok_or_else(|| invalid(format!("{ctx}: argument_json_object_required")))?;
        for key in ["claim", "evidence", "reasoning"] {
            let text = argument.get(key).and_then(Value::as_str).unwrap_or("");
            if text.trim().is_empty() {
                return Err(invalid(format!("{ctx}: argument_json_{key}_required")));
            }
        }

        // Article-level license verification: nested license is canonical and
        // must agree with both the flat fields and the audited sources row.
        let license = item.license.as_ref().ok_or_else(|| invalid(format!("{ctx}: license_object_required")))?;
        validate_license_pair(license.license_id.trim(), license.license_url.trim(), &ctx)?;
        if license.license_id.trim() != source.license_id.trim()
            || license.license_url.trim() != source.license_url.trim()
            || license.attribution.trim() != source.attribution.trim()
        {
            return Err(invalid(format!("{ctx}: license_mismatch_with_article")));
        }
        if license.evidence_url.trim() != source.evidence_url.trim()
            || license.evidence_sha256.trim() != source.evidence_sha256.trim()
        {
            return Err(invalid(format!("{ctx}: license_evidence_mismatch_with_article")));
        }
        if !license.verified_article_level {
            return Err(invalid(format!("{ctx}: verified_article_level_must_be_true")));
        }
        check_nonempty(&license.evidence_type, &ctx, "license.evidence_type")?;
        check_nonempty(&license.modifications, &ctx, "license.modifications")?;
        check_nonempty(&license.retrieved_at, &ctx, "license.retrieved_at")?;
        check_nonempty(&item.verified_at, &ctx, "verified_at")?;
        check_sha(&license.evidence_sha256, &ctx, "license.evidence_sha256")?;
        for (flat, nested, label) in [
            (&item.license_id, &license.license_id, "license_id"),
            (&item.license_url, &license.license_url, "license_url"),
            (&item.attribution, &license.attribution, "attribution"),
            (&item.license_evidence_url, &license.evidence_url, "license_evidence_url"),
            (&item.license_evidence_hash, &license.evidence_sha256, "license_evidence_hash"),
            (&item.retrieved_at, &license.retrieved_at, "retrieved_at"),
        ] {
            if !flat.trim().is_empty() && flat.trim() != nested.trim() {
                return Err(invalid(format!("{ctx}: {label}_flat_nested_mismatch")));
            }
        }
        // Flat fields are required by the import contract.
        for (flat, label) in [
            (&item.license_id, "license_id"),
            (&item.license_url, "license_url"),
            (&item.attribution, "attribution"),
            (&item.license_evidence_url, "license_evidence_url"),
            (&item.license_evidence_hash, "license_evidence_hash"),
            (&item.retrieved_at, "retrieved_at"),
        ] {
            if flat.trim().is_empty() {
                return Err(invalid(format!("{ctx}: {label}_flat_required")));
            }
        }
        if !item.retrieved_at.trim().is_empty() && item.retrieved_at.trim() != source.retrieved_at.trim() {
            return Err(invalid(format!("{ctx}: retrieved_at_mismatch_with_article")));
        }

        let doi_key = doi.to_ascii_lowercase();
        if !doi_quote_set.insert((doi_key, qhash.clone())) {
            return Err(invalid(format!("{ctx}: duplicate_doi_quote")));
        }
        *item_by_article.entry(article_key.to_string()).or_insert(0) += 1;
        source_seen.insert(article_key.to_string());
        *move_counts.entry(item.move_code.clone()).or_insert(0) += 1;
        *disc_item_counts.entry(item.discipline_code.clone()).or_insert(0) += 1;
        *pattern_counts.entry(item.pattern_kind.clone()).or_insert(0) += 1;
    }

    // Frequency must reflect the real pack-wide move count of this build.
    for (index, item) in items.iter().enumerate() {
        let actual = move_counts.get(&item.move_code).copied().unwrap_or(0);
        if item.frequency_in_corpus != Some(actual as i64) {
            return Err(invalid(format!(
                "item[{index}]: frequency_in_corpus_mismatch:expected_{actual}"
            )));
        }
    }

    for source in sources {
        let key = if !source.article_key.trim().is_empty() {
            source.article_key.trim()
        } else {
            source.article_id.trim()
        };
        let actual = item_by_article.get(key).copied().unwrap_or(0);
        if actual == 0 {
            return Err(invalid(format!("source_without_items:{key}")));
        }
        if let Some(declared) = source.item_count {
            if declared != actual {
                return Err(invalid(format!("source_item_count_mismatch:{key}")));
            }
        }
        *disc_article_counts.entry(source.discipline_code.clone()).or_insert(0) += 1;
    }
    for discipline in PACK_DISCIPLINES {
        if !disc_item_counts.contains_key(discipline) || !disc_article_counts.contains_key(discipline) {
            return Err(invalid(format!("discipline_coverage_missing:{discipline}")));
        }
    }
    if pattern_counts.len() != PACK_PATTERNS.len() {
        return Err(invalid("both_exemplar_and_template_patterns_required"));
    }

    if let Some(declared) = &counts.by_pattern_kind {
        if declared != &pattern_counts {
            return Err(invalid(format!(
                "manifest_by_pattern_kind_mismatch:{:?}",
                declared
            )));
        }
    }
    if let Some(declared) = &counts.by_discipline {
        let matches_items = declared == &disc_item_counts;
        let matches_articles = declared == &disc_article_counts;
        if !matches_items && !matches_articles {
            return Err(invalid("manifest_by_discipline_mismatch"));
        }
    }
    if let Some(item_ids) = &manifest.item_ids {
        let actual: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
        if item_ids != &actual {
            return Err(invalid("manifest_item_ids_order_mismatch"));
        }
    }
    Ok(())
}

/// Validate a complete pack from raw manifest + exact file bytes.
/// `enforce_scale` is true for all real imports; unit tests may use a tiny
/// fixture for validation mechanics while still testing the real bundle gate.
fn validate_pack(
    manifest_bytes: &[u8],
    files: &BTreeMap<String, Vec<u8>>,
    enforce_scale: bool,
) -> Result<ValidatedPack, String> {
    let manifest_raw = std::str::from_utf8(manifest_bytes)
        .map_err(|_| invalid("manifest_not_utf8"))?
        .to_string();
    let (manifest, manifest_value) = parse_manifest(manifest_bytes)?;
    let mut actual_bytes: BTreeMap<String, &Vec<u8>> = BTreeMap::new();
    for declared in &manifest.files {
        let Some(bytes) = files.get(&declared.path) else {
            return Err(invalid(format!("manifest_file_bytes_missing:{}", declared.path)));
        };
        if bytes.len() as u64 != declared.bytes {
            return Err(invalid(format!("manifest_file_bytes_mismatch:{}", declared.path)));
        }
        if sha256_hex(bytes) != declared.sha256 {
            return Err(invalid(format!("manifest_file_sha_mismatch:{}", declared.path)));
        }
        actual_bytes.insert(declared.path.clone(), bytes);
    }
    if actual_bytes.len() != REQUIRED_FILES.len() {
        return Err(invalid("extra_or_missing_pack_files"));
    }
    let items = parse_jsonl::<PackItem>(actual_bytes["items.jsonl"], "items")?;
    let sources = parse_jsonl::<SourceRow>(actual_bytes["sources.jsonl"], "sources")?;
    if enforce_scale {
        validate_contents(&manifest, &items, &sources)?;
    } else {
        let counts = manifest.counts.as_ref().ok_or_else(|| invalid("manifest_counts_required"))?;
        if counts.items as usize != items.len() || counts.articles as usize != sources.len() {
            return Err(invalid("synthetic_manifest_count_mismatch"));
        }
        let _ = validate_sources(&sources)?;
    }
    Ok(ValidatedPack {
        manifest,
        manifest_raw,
        manifest_sha256: sha256_hex(manifest_bytes),
        manifest_value,
        items,
        sources,
    })
}

// ----------------------------- status / items -----------------------------

fn db_now(conn: &Connection) -> Result<String, String> {
    conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))
        .map_err(|e| e.to_string())
}

fn count_map(conn: &Connection, version: &str, column: &str) -> Result<Value, String> {
    let allowed = ["discipline_code", "pattern_kind", "move_code", "section_code"];
    if !allowed.contains(&column) {
        return Err("invalid_count_column".into());
    }
    let mut st = conn
        .prepare(&format!(
            "SELECT {column}, COUNT(*) FROM reference_items
             WHERE provenance='builtin_open_license' AND knowledge_pack_version=?1
             GROUP BY {column} ORDER BY {column}"
        ))
        .map_err(|e| e.to_string())?;
    let rows = st
        .query_map(params![version], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut map = Map::new();
    for row in rows {
        let (key, count) = row.map_err(|e| e.to_string())?;
        if let Some(key) = key {
            map.insert(key, json!(count));
        }
    }
    Ok(Value::Object(map))
}

fn counts_from_manifest(manifest: &Manifest) -> Value {
    let counts = manifest.counts.as_ref();
    json!({
        "articles": counts.map(|c| c.articles).unwrap_or(0),
        "items": counts.map(|c| c.items).unwrap_or(0),
        "byDiscipline": counts.and_then(|c| c.by_discipline.clone()).map(|m| json!(m)).unwrap_or_else(|| json!({})),
        "byPatternKind": counts.and_then(|c| c.by_pattern_kind.clone()).map(|m| json!(m)).unwrap_or_else(|| json!({})),
        "by_discipline": counts.and_then(|c| c.by_discipline.clone()).map(|m| json!(m)).unwrap_or_else(|| json!({})),
        "by_pattern_kind": counts.and_then(|c| c.by_pattern_kind.clone()).map(|m| json!(m)).unwrap_or_else(|| json!({})),
    })
}

fn default_move_labels() -> Map<String, Value> {
    let labels = [
        ("B1", "背景与语境"),
        ("B2", "研究空白"),
        ("B3", "目的与假设"),
        ("M1", "研究设计"),
        ("M2", "分析方法"),
        ("R1", "主要结果"),
        ("R2", "次要结果"),
        ("D1", "主要解释"),
        ("D2", "与已有研究比较"),
        ("D3", "局限性"),
        ("D4", "启示与意义"),
        ("T1", "过渡与总结"),
    ];
    let mut map = Map::new();
    for (code, label) in labels {
        map.insert(code.to_string(), Value::String(label.to_string()));
    }
    map
}

fn active_version(conn: &Connection) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT version FROM knowledge_packs WHERE state='active' LIMIT 1",
        [],
        |r| r.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Status for the knowledge-base page: active version/counts, coverage hints,
/// target progress, version history and import audit log.
pub fn status(conn: &Connection) -> Result<Value, String> {
    let active: Option<(String, String, String, i64, i64, String, Option<String>)> = conn
        .query_row(
            "SELECT version,source,manifest_json,item_count,article_count,imported_at,activated_at
             FROM knowledge_packs WHERE state='active' LIMIT 1",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let mut active_version_str: Option<String> = None;
    let mut manifest_value: Value = Value::Null;
    let mut license_summary: Value = Value::Null;
    let mut coverage: Value = Value::Null;
    let mut move_labels = default_move_labels();
    let mut active_counts: Value = Value::Null;

    if let Some((version, _source, manifest_json, _items, _articles, _imported, _activated)) = &active {
        active_version_str = Some(version.clone());
        if let Ok(parsed) = serde_json::from_str::<Value>(manifest_json) {
            manifest_value = parsed;
        }
        if let Some(m) = manifest_value.as_object() {
            if let Some(v) = m.get("license_summary") {
                license_summary = v.clone();
            }
            if let Some(v) = m.get("coverage") {
                coverage = v.clone();
            }
            if let Some(Value::Object(labels)) = m.get("move_labels") {
                for (k, v) in labels {
                    move_labels.insert(k.clone(), v.clone());
                }
            }
        }
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM reference_items WHERE provenance='builtin_open_license' AND knowledge_pack_version=?1",
                params![version],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let enabled: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM reference_items WHERE provenance='builtin_open_license' AND knowledge_pack_version=?1 AND is_enabled=1",
                params![version],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let articles: i64 = conn
            .query_row(
                "SELECT COUNT(DISTINCT knowledge_article_id) FROM reference_items WHERE provenance='builtin_open_license' AND knowledge_pack_version=?1",
                params![version],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        active_counts = json!({
            "items": total,
            "articles": articles,
            "enabled": enabled,
            "byDiscipline": count_map(conn, version, "discipline_code")?,
            "byPatternKind": count_map(conn, version, "pattern_kind")?,
            "byMove": count_map(conn, version, "move_code")?,
            "bySection": count_map(conn, version, "section_code")?,
        });
    }

    let normative_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM reference_items WHERE provenance='builtin_normative'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    let mut versions = Vec::new();
    {
        let mut st = conn
            .prepare(
                "SELECT version,state,source,manifest_json,item_count,article_count,imported_at,activated_at
                 FROM knowledge_packs
                 ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, imported_at DESC, version DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = st
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, Option<String>>(7)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (version, state, source, manifest_json, item_count, article_count, imported_at, activated_at) =
                row.map_err(|e| e.to_string())?;
            let parsed: Value = serde_json::from_str(&manifest_json).unwrap_or(Value::Null);
            let counts = json!({
                "articles": parsed.pointer("/counts/articles").and_then(Value::as_u64).unwrap_or(article_count as u64),
                "items": parsed.pointer("/counts/items").and_then(Value::as_u64).unwrap_or(item_count as u64),
                "byDiscipline": parsed.pointer("/counts/by_discipline").cloned().unwrap_or_else(|| json!({})),
                "byPatternKind": parsed.pointer("/counts/by_pattern_kind").cloned().unwrap_or_else(|| json!({})),
                "by_discipline": parsed.pointer("/counts/by_discipline").cloned().unwrap_or_else(|| json!({})),
                "by_pattern_kind": parsed.pointer("/counts/by_pattern_kind").cloned().unwrap_or_else(|| json!({})),
            });
            versions.push(json!({
                "version": version,
                "state": state,
                "active": state == "active",
                "bundled": source == "bundled",
                "source": source,
                "importedAt": imported_at,
                "activatedAt": activated_at,
                "counts": counts,
                "generatedAt": parsed.pointer("/generated_at").and_then(Value::as_str),
                "description": parsed.pointer("/description").and_then(Value::as_str),
                "licenseSummary": parsed.pointer("/license_summary").cloned().unwrap_or(Value::Null),
                "coverage": parsed.pointer("/coverage").cloned().unwrap_or(Value::Null),
            }));
        }
    }

    let mut import_log = Vec::new();
    {
        let mut st = conn
            .prepare(
                "SELECT id,action,from_version,to_version,status,report_json,created_at
                 FROM knowledge_pack_imports ORDER BY id DESC LIMIT 20",
            )
            .map_err(|e| e.to_string())?;
        let rows = st
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (id, action, from_version, to_version, status_text, report_json, created_at) =
                row.map_err(|e| e.to_string())?;
            let report: Value = serde_json::from_str(&report_json).unwrap_or(Value::Null);
            let note = report.get("note").and_then(Value::as_str).map(str::to_string);
            import_log.push(json!({
                "id": id,
                "action": action,
                "fromVersion": from_version,
                "toVersion": to_version,
                "status": status_text,
                "createdAt": created_at,
                "note": note,
                "report": report,
            }));
        }
    }

    Ok(json!({
        "activeVersion": active_version_str,
        "activeCounts": active_counts,
        "target": {
            "initialArticles": TARGET_INITIAL_ARTICLES,
            "initialItems": TARGET_INITIAL_ITEMS,
            "targetArticles": TARGET_ARTICLES,
            "targetItems": TARGET_ITEMS,
        },
        "coverage": coverage,
        "licenseSummary": license_summary,
        "moveLabels": Value::Object(move_labels),
        "manifest": manifest_value,
        "versions": versions,
        "importLog": import_log,
        "normativeCount": normative_count,
        "bundledVersion": BUNDLED_PACK_VERSION,
        "itemCount": active.as_ref().map(|a| a.3).unwrap_or(0),
        "articleCount": active.as_ref().map(|a| a.4).unwrap_or(0),
    }))
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

/// List items from the active pack only (plus locale filters and a simple
/// local substring search; no network, no FTS requirement).
pub fn items(conn: &Connection, filter: &KnowledgeItemFilter) -> Result<Vec<ReferenceItem>, String> {
    let mut sql = format!(
        "SELECT {ITEM_COLS} FROM reference_items ri
         WHERE ri.provenance='builtin_open_license'
           AND EXISTS (SELECT 1 FROM knowledge_packs kp WHERE kp.version=ri.knowledge_pack_version AND kp.state='active')"
    );
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    if filter.include_disabled != Some(true) {
        sql.push_str(" AND ri.is_enabled=1");
    }
    for (field, value) in [
        ("discipline_code", filter.discipline.as_deref()),
        ("move_code", filter.move_code.as_deref()),
        ("pattern_kind", filter.pattern_kind.as_deref()),
        ("section_code", filter.section_code.as_deref()),
    ] {
        if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
            sql.push_str(&format!(" AND ri.{field}=?"));
            values.push(value.to_string().into());
        }
    }
    if let Some(query) = filter.query.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        let limited: String = query.chars().take(120).collect();
        let pattern = format!("%{}%", escape_like(&limited));
        let searchable = [
            "ri.quote",
            "ri.source_title",
            "ri.authors_json",
            "ri.source_venue",
            "ri.applicability",
            "ri.analysis_json",
            "ri.argument_json",
            "ri.wording_features_json",
            "ri.locator",
            "ri.move_code",
            "ri.section_code",
        ];
        sql.push_str(" AND (");
        for (i, column) in searchable.iter().enumerate() {
            if i > 0 {
                sql.push_str(" OR ");
            }
            sql.push_str(&format!("{column} LIKE ? ESCAPE '\\'"));
            values.push(pattern.clone().into());
        }
        sql.push(')');
    }
    sql.push_str(" ORDER BY ri.knowledge_article_id, ri.created_at, ri.id");
    let mut st = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = st
        .query_map(params_from_iter(values.iter()), reference::row_to_item)
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

// ----------------------------- import / rollback -----------------------------

fn build_license_meta(item: &PackItem, license: &LicenseNested, verified_at: &str) -> Value {
    json!({
        "license_id": license.license_id.trim(),
        "license_url": license.license_url.trim(),
        "attribution": license.attribution.trim(),
        "license_evidence_url": license.evidence_url.trim(),
        "license_evidence_hash": license.evidence_sha256.trim(),
        "evidence_type": license.evidence_type.trim(),
        "verified_article_level": true,
        "modifications": license.modifications.trim(),
        "retrieved_at": license.retrieved_at.trim(),
        "verified_at": verified_at.trim(),
        "source_doi": item.source_doi.trim(),
        "source_title": item.source_title.trim(),
        "source_year": item.source_year,
        "source_venue": item.source_venue.trim(),
    })
}

fn insert_validated_pack(
    conn: &Connection,
    pack: &ValidatedPack,
    action: &str,
    source_kind: &str,
) -> Result<Value, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
    let version = pack.manifest.knowledge_pack_version.trim();
    let existing: Option<String> = tx
        .query_row(
            "SELECT version FROM knowledge_packs WHERE version=?1",
            params![version],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
    if existing.is_some() {
        return Err("knowledge_pack_version_already_installed".into());
    }
    let previous: Option<String> = tx
        .query_row("SELECT version FROM knowledge_packs WHERE state='active'", [], |r| r.get(0))
        .optional()
        .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
    if let Some(prev) = &previous {
        tx.execute(
            "UPDATE knowledge_packs SET state='superseded', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE version=?1",
            params![prev],
        )
        .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
    }
    tx.execute(
        "INSERT INTO knowledge_packs(version,state,source,manifest_json,manifest_sha256,item_count,article_count,imported_at,activated_at,updated_at)
         VALUES(?1,'active',?2,?3,?4,?5,?6,
                strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        params![
            version,
            source_kind,
            pack.manifest_raw,
            pack.manifest_sha256,
            pack.items.len() as i64,
            pack.sources.len() as i64
        ],
    )
    .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;

    // Preserve the user's disable choice for the same excerpt across versions.
    let mut prior_enabled: HashMap<(String, String), i64> = HashMap::new();
    {
        let mut st = tx
            .prepare(
                "SELECT knowledge_article_id, quote_hash, is_enabled FROM reference_items
                 WHERE provenance='builtin_open_license' AND knowledge_article_id IS NOT NULL
                 ORDER BY updated_at, id",
            )
            .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
        let rows = st
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
        for row in rows {
            let (article, qhash, enabled) = row.map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
            prior_enabled.insert((article, qhash), enabled);
        }
    }

    const INSERT_SQL: &str = "INSERT INTO reference_items(
        id, quote, quote_hash, source_title, authors_json, year, venue, locator, doi_or_url,
        provenance, verification_status, function_tags_json, function_tags_source,
        discipline_code, discipline_tags_json, discipline_source, pattern_kind, applicability,
        builtin_catalog_id, builtin_version, license_meta_json, is_enabled,
        license_id, license_url, attribution, source_doi, source_year, source_venue, source_url,
        quote_verified, move_code, section_code, knowledge_pack_version, knowledge_article_id,
        analysis_json, argument_json, wording_features_json, frequency_in_corpus,
        license_evidence_url, license_evidence_hash, license_retrieved_at, license_verified_at
    ) VALUES(
        :id, :quote, :quote_hash, :source_title, :authors_json, :year, :venue, :locator, :doi_or_url,
        'builtin_open_license', 'builtin_open_license_verified', :function_tags_json, :function_tags_source,
        :discipline_code, :discipline_tags_json, 'open_license_manifest', :pattern_kind, :applicability,
        :builtin_catalog_id, :builtin_version, :license_meta_json, :is_enabled,
        :license_id, :license_url, :attribution, :source_doi, :source_year, :source_venue, :source_url,
        1, :move_code, :section_code, :knowledge_pack_version, :knowledge_article_id,
        :analysis_json, :argument_json, :wording_features_json, :frequency_in_corpus,
        :license_evidence_url, :license_evidence_hash, :license_retrieved_at, :license_verified_at
    )";

    for (index, item) in pack.items.iter().enumerate() {
        let license = item.license.as_ref().ok_or_else(|| invalid(format!("item[{index}]: license_missing")))?;
        let article_id = item.article_id.trim();
        let qhash = sha256_hex(item.quote.as_bytes());
        let enabled = prior_enabled
            .get(&(article_id.to_string(), qhash.clone()))
            .copied()
            .unwrap_or(1);
        let authors_json = serde_json::to_string(&item.authors).map_err(|e| e.to_string())?;
        let function_tags_json = serde_json::to_string(&item.function_tags).map_err(|e| e.to_string())?;
        let function_tags_source = if item.function_tags.is_empty() { "none" } else { "open_license_manifest" };
        let discipline_tags_json = serde_json::to_string(&[item.discipline_code.trim()]).map_err(|e| e.to_string())?;
        let license_meta_json = build_license_meta(item, license, item.verified_at.trim()).to_string();
        let analysis_json = merged_analysis(item)?.to_string();
        let argument_json = item.argument_json.clone().unwrap_or_else(|| json!({})).to_string();
        let wording_features_json = item.wording_features.to_string();
        let doi_or_url = item.doi_or_url.trim();
        let source_url = item.source_url.trim();
        tx.execute(
            INSERT_SQL,
            rusqlite::named_params! {
                ":id": item.id.trim(),
                ":quote": item.quote,
                ":quote_hash": qhash,
                ":source_title": item.source_title.trim(),
                ":authors_json": authors_json,
                ":year": item.source_year,
                ":venue": item.source_venue.trim(),
                ":locator": item.locator.trim(),
                ":doi_or_url": doi_or_url,
                ":function_tags_json": function_tags_json,
                ":function_tags_source": function_tags_source,
                ":discipline_code": item.discipline_code.trim(),
                ":discipline_tags_json": discipline_tags_json,
                ":pattern_kind": item.pattern_kind.trim(),
                ":applicability": item.applicability.trim(),
                ":builtin_catalog_id": item.builtin_catalog_id.trim(),
                ":builtin_version": version,
                ":license_meta_json": license_meta_json,
                ":is_enabled": enabled,
                ":license_id": license.license_id.trim(),
                ":license_url": license.license_url.trim(),
                ":attribution": license.attribution.trim(),
                ":source_doi": item.source_doi.trim(),
                ":source_year": item.source_year,
                ":source_venue": item.source_venue.trim(),
                ":source_url": source_url,
                ":move_code": item.move_code.trim(),
                ":section_code": item.section_code.trim(),
                ":knowledge_pack_version": version,
                ":knowledge_article_id": article_id,
                ":analysis_json": analysis_json,
                ":argument_json": argument_json,
                ":wording_features_json": wording_features_json,
                ":frequency_in_corpus": item.frequency_in_corpus,
                ":license_evidence_url": license.evidence_url.trim(),
                ":license_evidence_hash": license.evidence_sha256.trim(),
                ":license_retrieved_at": license.retrieved_at.trim(),
                ":license_verified_at": item.verified_at.trim(),
            },
        )
        .map_err(|e| format!("knowledge_pack_db_error: item[{index}] insert failed: {e}"))?;
    }

    let note = match action {
        "seed_bundled" => format!(
            "已将内置知识库 {} 载入本地：{} 条摘录 / {} 篇文章",
            version,
            pack.items.len(),
            pack.sources.len()
        ),
        "update" => format!(
            "知识库已更新到 {}：{} 条摘录 / {} 篇文章",
            version,
            pack.items.len(),
            pack.sources.len()
        ),
        _ => format!("知识库已切换到 {}", version),
    };
    let report = json!({
        "items": pack.items.len(),
        "articles": pack.sources.len(),
        "manifest_sha256": pack.manifest_sha256,
        "previous_version": previous,
        "note": note,
        "license_summary": pack.manifest.license_summary,
        "counts": counts_from_manifest(&pack.manifest),
    });
    tx.execute(
        "INSERT INTO knowledge_pack_imports(action,from_version,to_version,status,report_json)
         VALUES(?1,?2,?3,'success',?4)",
        params![action, previous, version, report.to_string()],
    )
    .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;

    reference::rebuild_reference_fts(&tx).map_err(|e| format!("knowledge_pack_fts_error: {e}"))?;
    tx.commit().map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
    Ok(report)
}

fn bundled_files() -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    files.insert("items.jsonl".to_string(), BUNDLED_ITEMS_JSONL.as_bytes().to_vec());
    files.insert("sources.jsonl".to_string(), BUNDLED_SOURCES_JSONL.as_bytes().to_vec());
    files.insert("LICENSES.md".to_string(), BUNDLED_LICENSES_MD.as_bytes().to_vec());
    files
}

/// First startup / post-migration seed. Does nothing when any pack is already
/// recorded, so user rollback state and disabled flags survive restarts.
pub fn ensure_bundled_pack(conn: &Connection) -> Result<usize, String> {
    let existing: i64 = conn
        .query_row("SELECT COUNT(*) FROM knowledge_packs", [], |r| r.get(0))
        .map_err(|e| format!("knowledge_pack_db_error: {e}"))?;
    if existing > 0 {
        return Ok(0);
    }
    let files = bundled_files();
    let pack = validate_pack(BUNDLED_MANIFEST_JSON.as_bytes(), &files, true)?;
    if pack.manifest.knowledge_pack_version != BUNDLED_PACK_VERSION {
        return Err("bundled_manifest_version_mismatch".into());
    }
    insert_validated_pack(conn, &pack, "seed_bundled", "bundled")?;
    Ok(pack.items.len())
}

// ----------------------------- explicit network update -----------------------------

fn validate_manifest_url(url: &str) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") {
        let host = &lower["https://".len()..];
        if !host.is_empty() && !host.starts_with('/') {
            return Ok(());
        }
    }
    if lower.starts_with("http://127.0.0.1:") || lower.starts_with("http://localhost:") {
        return Ok(());
    }
    if lower.starts_with("http://127.0.0.1/") || lower.starts_with("http://localhost/") {
        return Ok(());
    }
    Err("manifest_url_must_be_https_or_local_test_server".into())
}

fn sibling_url(manifest_url: &str, file_path: &str) -> Result<String, String> {
    if !REQUIRED_FILES.contains(&file_path) {
        return Err(invalid(format!("unexpected_pack_file:{file_path}")));
    }
    let Some((base, _last)) = manifest_url.rsplit_once('/') else {
        return Err("invalid_manifest_url".into());
    };
    if !(base.starts_with("https://") || base.starts_with("http://127.0.0.1") || base.starts_with("http://localhost")) {
        return Err("invalid_manifest_url".into());
    }
    Ok(format!("{base}/{file_path}"))
}

fn fetch_bytes(url: &str, max_bytes: usize, what: &str) -> Result<Vec<u8>, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(FETCH_TIMEOUT_SECS))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("knowledge_pack_fetch_client_error: {}", e.without_url()))?;
    let response = client
        .get(url)
        .header("User-Agent", "ResearchReader/0.3 knowledge-pack-update")
        .send()
        .map_err(|e| format!("knowledge_pack_fetch_failed: {}: {}", what, e.without_url()))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("knowledge_pack_fetch_failed: {what}: http_status_{}", status.as_u16()));
    }
    if let Some(length) = response.content_length() {
        if length > max_bytes as u64 {
            return Err(format!("knowledge_pack_fetch_failed: {what}: file_too_large"));
        }
    }
    let bytes = response
        .bytes()
        .map_err(|e| format!("knowledge_pack_fetch_failed: {what}: {}", e.without_url()))?;
    if bytes.len() > max_bytes {
        return Err(format!("knowledge_pack_fetch_failed: {what}: file_too_large"));
    }
    Ok(bytes.to_vec())
}

fn fetch_manifest_only(manifest_url: &str) -> Result<(Vec<u8>, Manifest, Value), String> {
    validate_manifest_url(manifest_url)?;
    let bytes = fetch_bytes(manifest_url, MAX_MANIFEST_BYTES, "manifest.json")?;
    let (manifest, value) = parse_manifest(&bytes)?;
    Ok((bytes, manifest, value))
}

fn fetch_validated_pack(manifest_url: &str) -> Result<ValidatedPack, String> {
    let (manifest_bytes, manifest, _value) = fetch_manifest_only(manifest_url)?;
    let mut files = BTreeMap::new();
    for declared in &manifest.files {
        let max = match declared.path.as_str() {
            "items.jsonl" => MAX_ITEMS_BYTES,
            "sources.jsonl" => MAX_SOURCES_BYTES,
            _ => MAX_LICENSES_BYTES,
        };
        if declared.bytes > max as u64 {
            return Err(invalid(format!("declared_file_too_large:{}", declared.path)));
        }
        let url = sibling_url(manifest_url, &declared.path)?;
        let bytes = fetch_bytes(&url, max, &declared.path)?;
        files.insert(declared.path.clone(), bytes);
    }
    validate_pack(&manifest_bytes, &files, true)
}

/// Explicit user-triggered check: fetch only the manifest (no pack files are
/// installed and the active pack is untouched). This is the only read-only
/// network operation besides a provider request.
pub fn check_update(conn: &Connection, manifest_url: &str) -> Result<Value, String> {
    let url = manifest_url.trim();
    let (_bytes, manifest, value) = fetch_manifest_only(url)?;
    let current = active_version(conn)?;
    let latest = manifest.knowledge_pack_version.trim().to_string();
    let update_available = current.as_deref() != Some(latest.as_str());
    Ok(json!({
        "checkedAt": db_now(conn)?,
        "manifestUrl": url,
        "currentVersion": current,
        "latestVersion": latest,
        "updateAvailable": update_available,
        "latest": {
            "version": latest,
            "generatedAt": manifest.generated_at,
            "description": manifest.description,
            "counts": counts_from_manifest(&manifest),
            "licenseSummary": value.get("license_summary").cloned().unwrap_or(Value::Null),
            "coverage": value.get("coverage").cloned().unwrap_or(Value::Null),
            "files": manifest.files,
        },
    }))
}

/// Explicit user-triggered update: download the manifest + pack files, verify
/// every checksum/license/quote/cross-reference gate, then install atomically.
/// Any failure leaves the current active pack and rows untouched.
pub fn apply_update(
    conn: &Connection,
    manifest_url: &str,
    expected_version: &str,
    confirmed: bool,
) -> Result<Value, String> {
    if !confirmed {
        return Err("confirmation_required".into());
    }
    let url = manifest_url.trim();
    let expected = expected_version.trim();
    if expected.is_empty() {
        return Err("expected_version_required".into());
    }
    let pack = fetch_validated_pack(url)?;
    if pack.manifest.knowledge_pack_version.trim() != expected {
        return Err(format!(
            "expected_version_mismatch: expected {expected}, manifest has {}",
            pack.manifest.knowledge_pack_version
        ));
    }
    insert_validated_pack(conn, &pack, "update", "update")?;
    status(conn)
}

/// Offline rollback to a previously retained pack version. Text rows are never
/// rewritten or downloaded; only the active state flips (and the old version's
/// previous disable choices remain exactly as they were).
pub fn rollback(conn: &Connection, version: &str, confirmed: bool) -> Result<Value, String> {
    if !confirmed {
        return Err("confirmation_required".into());
    }
    let version = version.trim();
    if version.is_empty() {
        return Err("version_required".into());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let target: Option<String> = tx
        .query_row("SELECT state FROM knowledge_packs WHERE version=?1", params![version], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(state) = target else {
        return Err("knowledge_pack_version_not_found".into());
    };
    if state == "active" {
        return Err("version_already_active".into());
    }
    let current: Option<String> = tx
        .query_row("SELECT version FROM knowledge_packs WHERE state='active'", [], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE knowledge_packs SET state='superseded', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE state='active'",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE knowledge_packs SET state='active', activated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE version=?1",
        params![version],
    )
    .map_err(|e| e.to_string())?;
    let report = json!({
        "reactivated_version": version,
        "previous_active": current,
        "note": format!("已离线回滚到知识库版本 {version}；未重新下载或改写任何摘录"),
    });
    tx.execute(
        "INSERT INTO knowledge_pack_imports(action,from_version,to_version,status,report_json)
         VALUES('rollback',?1,?2,'success',?3)",
        params![current, version, report.to_string()],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    status(conn)
}
