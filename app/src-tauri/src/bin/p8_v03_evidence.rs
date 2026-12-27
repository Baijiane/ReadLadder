//! v0.3 first-delivery backend evidence: bundled open-license knowledge pack,
//! license audit, controlled retrieval/disable, one-click favorite, argument trio,
//! and reading-parse validation extensions. Runs against a fresh temp profile.
use research_reader_lib::{argument_trio, db, knowledge, reading, reference};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

const PACK_MANIFEST: &str = include_str!("../../resources/knowledge/biomed-open-v1.0.0/manifest.json");
const PACK_ITEMS: &str = include_str!("../../resources/knowledge/biomed-open-v1.0.0/items.jsonl");
const PACK_SOURCES: &str = include_str!("../../resources/knowledge/biomed-open-v1.0.0/sources.jsonl");
const PACK_LICENSES: &str = include_str!("../../resources/knowledge/biomed-open-v1.0.0/LICENSES.md");

const ALLOWED_LICENSES: [&str; 3] = ["CC-BY-4.0", "CC-BY-3.0", "CC0-1.0"];
const MOVES: [&str; 12] = ["B1", "B2", "B3", "M1", "M2", "R1", "R2", "D1", "D2", "D3", "D4", "T1"];
const SECTIONS: [&str; 6] = ["abstract", "introduction", "methods", "results", "discussion", "conclusion"];
const DISCIPLINES: [&str; 4] = ["oncology_immunology", "biomedicine", "clinical_medicine", "public_health_epidemiology"];

fn nonempty(v: &Option<String>) -> bool {
    v.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
}
fn hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn ref_support(rid: &str, quote: &str) -> Value {
    json!({
        "basis": "reference",
        "reference_ids": [rid],
        "evidence": [{"reference_id": rid, "quote": quote}]
    })
}

fn first_ascii_words(text: &str) -> Vec<String> {
    let mut words: Vec<String> = text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 5 && w.chars().any(|c| c.is_ascii_alphabetic()))
        .map(|w| w.to_ascii_lowercase())
        .collect();
    words.sort_by(|a, b| b.len().cmp(&a.len()).then(a.cmp(b)));
    words.dedup();
    words
}

fn retrieval_for(
    conn: &Connection,
    request_id: &str,
    query: &str,
    corpus_type: Option<&str>,
    discipline: Option<&str>,
) -> reference::RetrievalResult {
    let mut filters = reference::QueryFilters::default();
    if let Some(c) = corpus_type {
        filters.corpus_type = vec![c.to_string()];
    }
    if let Some(d) = discipline {
        filters.discipline = Some(d.to_string());
    }
    reference::retrieve(
        conn,
        &reference::RetrievalRequest {
            request_id: request_id.into(),
            query: query.into(),
            filters,
            prompt_version: "retrieval-curation.prompt.v1".into(),
            limit: 8,
        },
    )
    .expect("retrieval should succeed")
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut out_dir = PathBuf::from(r"..\docs\evidence\v0.3-first-delivery");
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--out" => {
                i += 1;
                out_dir = args[i].clone().into();
            }
            other => {
                eprintln!("unknown argument {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }
    std::fs::create_dir_all(&out_dir).unwrap();

    let root = std::env::temp_dir().join(format!("rr_p8_v03_evidence_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("backups")).unwrap();
    let (conn, report) = db::open_and_migrate(&root.join("research-reader.sqlite3"), &root.join("backups")).unwrap();

    let mut checks: Vec<Value> = vec![];
    macro_rules! add {
        ($id:expr, $ok:expr, $d:expr) => {{
            let ok: bool = $ok;
            checks.push(json!({"id": $id, "passed": ok, "detail": $d}));
        }};
    }

    // ---------- schema / integrity ----------
    let snap = db::schema_snapshot(&conn).unwrap();
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
    let fk: i64 = conn.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0)).unwrap();
    add!("p8_schema_v6_18_business_tables_integrity_ok", snap.user_version == 6 && snap.business_tables.len() == 18 && integrity == "ok" && fk == 0, format!("user_version={} business_tables={} integrity={} fk_violations={}", snap.user_version, snap.business_tables.len(), integrity, fk));
    add!("p8_migration_0006_applied", report.to_version == 6 && report.from_version == 0, format!("from={} to={} applied={:?}", report.from_version, report.to_version, report.applied));

    // ---------- bundled pack seed ----------
    let norm = reference::ensure_builtin_catalog(&conn).unwrap();
    let seed1 = knowledge::ensure_bundled_pack(&conn).unwrap();
    let status = knowledge::status(&conn).unwrap();
    let seed2 = knowledge::ensure_bundled_pack(&conn).unwrap();
    let items_all = knowledge::items(&conn, &knowledge::KnowledgeItemFilter { include_disabled: Some(true), ..Default::default() }).unwrap();
    let items_default = knowledge::items(&conn, &knowledge::KnowledgeItemFilter::default()).unwrap();
    let total_items = items_all.len();
    let total_articles = items_all.iter().filter_map(|x| x.knowledge_article_id.clone()).collect::<HashSet<_>>().len();
    add!("p8_bundled_pack_seeded_once_idempotent", norm == 6 && seed1 == total_items && seed1 >= 80 && seed1 <= 160 && seed2 == 0 && items_default.len() == total_items, format!("normative_seeded={} seed1={} seed2_after_second_start={} total_items={} default_items={}", norm, seed1, seed2, total_items, items_default.len()));
    add!("p8_pack_initial_scale_20_40_articles_80_160_items", total_articles >= 20 && total_articles <= 40 && total_items >= 80 && total_items <= 160, format!("articles={} items={} initial_target=20-40/80-160 final_target=60-120/200-400", total_articles, total_items));
    add!("p8_pack_four_biomedical_disciplines_and_both_patterns", DISCIPLINES.iter().all(|d| items_all.iter().any(|x| x.discipline_code.as_deref() == Some(*d))) && items_all.iter().any(|x| x.pattern_kind.as_deref() == Some("exemplar_analysis")) && items_all.iter().any(|x| x.pattern_kind.as_deref() == Some("sentence_template")), format!("disciplines={:?} patterns={}", DISCIPLINES.iter().map(|d| (d, items_all.iter().filter(|x| x.discipline_code.as_deref() == Some(*d)).count())).collect::<Vec<_>>(), items_all.iter().filter_map(|x| x.pattern_kind.clone()).collect::<HashSet<_>>().len()));
    let used_moves: HashSet<String> = items_all.iter().filter_map(|x| x.move_code.clone()).collect();
    let used_sections: HashSet<String> = items_all.iter().filter_map(|x| x.section_code.clone()).collect();
    add!("p8_imrad_move_section_coverage", used_moves.len() >= 4 && used_sections.len() >= 3 && used_moves.iter().all(|m| MOVES.contains(&m.as_str())) && used_sections.iter().all(|s| SECTIONS.contains(&s.as_str())), format!("moves={} sections={}", used_moves.len(), used_sections.len()));
    add!("p8_status_reports_active_version_versions_and_target", status["activeVersion"] == "biomed-open-v1.0.0" && status["activeCounts"]["items"].as_u64() == Some(total_items as u64) && status["versions"].as_array().map(|a| a.len()).unwrap_or(0) >= 1 && status["importLog"].as_array().map(|a| a.len()).unwrap_or(0) >= 1 && status["target"]["targetArticles"].as_u64() == Some(60) && status["target"]["targetItems"].as_u64() == Some(200) && status["normativeCount"].as_i64() == Some(6), format!("active={} versions={} imports={} target={} normative={}", status["activeVersion"], status["versions"].as_array().map(|a| a.len()).unwrap_or(0), status["importLog"].as_array().map(|a| a.len()).unwrap_or(0), status["target"], status["normativeCount"]));

    // ---------- manifest / checksum / embedded pack audit ----------
    let manifest: Value = serde_json::from_str(PACK_MANIFEST).expect("bundled manifest parses");
    let embedded: HashMap<&str, &str> = HashMap::from([("items.jsonl", PACK_ITEMS), ("sources.jsonl", PACK_SOURCES), ("LICENSES.md", PACK_LICENSES)]);
    let files = manifest["files"].as_array().cloned().unwrap_or_default();
    let files_ok = files.len() == 3 && files.iter().all(|f| {
        let path = f["path"].as_str().unwrap_or("");
        embedded.get(path).map(|data| reference::sha256_hex(data.as_bytes()) == f["sha256"].as_str().unwrap_or("") && data.len() as u64 == f["bytes"].as_u64().unwrap_or(u64::MAX)).unwrap_or(false)
    });
    let manifest_counts = manifest["counts"]["items"].as_u64().map(|x| x as usize) == Some(total_items) && manifest["counts"]["articles"].as_u64().map(|x| x as usize) == Some(total_articles);
    add!("p8_bundled_manifest_sha256_bytes_and_counts_match_embedded_files", files_ok && manifest_counts && manifest["schema_version"] == "knowledge-pack.v1" && manifest["knowledge_pack_version"] == "biomed-open-v1.0.0", format!("files_ok={} manifest_counts_match={} files={:?}", files_ok, manifest_counts, files.iter().filter_map(|f| f["path"].as_str()).collect::<Vec<_>>()));
    let src_list = manifest["source_list"].as_array().cloned().unwrap_or_default();
    add!("p8_manifest_source_list_matches_article_count", src_list.len() == total_articles, format!("source_list={} unique_articles={}", src_list.len(), total_articles));

    // ---------- article-level license audit over every row ----------
    let mut license_failures: Vec<String> = vec![];
    let mut license_counts: HashMap<String, usize> = HashMap::new();
    for it in &items_all {
        let mut bad = |why: &str| license_failures.push(format!("{}: {}", it.id, why));
        if it.provenance != "builtin_open_license" { bad("provenance"); }
        if it.verification_status != "builtin_open_license_verified" { bad("verification_status"); }
        if !it.quote_verified || !it.is_enabled { bad("quote_verified/is_enabled"); }
        let lic = it.license_id.clone().unwrap_or_default();
        if !ALLOWED_LICENSES.contains(&lic.as_str()) { bad("license_id"); }
        *license_counts.entry(lic.clone()).or_insert(0) += 1;
        if !nonempty(&it.license_url) || !it.license_url.as_deref().unwrap_or("").starts_with("https://") { bad("license_url"); }
        if !nonempty(&it.attribution) { bad("attribution"); }
        if !nonempty(&it.source_doi) || it.source_title.trim().is_empty() || it.source_year.is_none() || !nonempty(&it.source_venue) { bad("source fields"); }
        if it.authors_json.trim().is_empty() || it.authors_json == "[]" { bad("authors_json"); }
        if !nonempty(&it.builtin_catalog_id) || !nonempty(&it.builtin_version) { bad("builtin_catalog"); }
        if it.knowledge_pack_version.as_deref() != Some("biomed-open-v1.0.0") || !nonempty(&it.knowledge_article_id) { bad("knowledge version/article"); }
        if !matches!(it.pattern_kind.as_deref(), Some("exemplar_analysis") | Some("sentence_template")) { bad("pattern_kind"); }
        if !it.move_code.as_deref().map(|m| MOVES.contains(&m)).unwrap_or(false) { bad("move_code"); }
        if !it.section_code.as_deref().map(|s| SECTIONS.contains(&s)).unwrap_or(false) { bad("section_code"); }
        if it.quote.chars().count() == 0 || it.quote.chars().count() > 1200 { bad("quote length"); }
        if reference::sha256_hex(it.quote.as_bytes()) != it.quote_hash { bad("quote_hash"); }
        if !nonempty(&it.license_evidence_url) || !it.license_evidence_url.as_deref().unwrap_or("").starts_with("https://") { bad("license_evidence_url"); }
        if !it.license_evidence_hash.as_deref().map(hex64).unwrap_or(false) { bad("license_evidence_hash"); }
        if !nonempty(&it.license_retrieved_at) || !nonempty(&it.license_verified_at) { bad("license timestamps"); }
        let meta = serde_json::from_str::<Value>(it.license_meta_json.as_deref().unwrap_or("{}")).unwrap_or(Value::Null);
        if meta["license_id"].as_str() != Some(lic.as_str()) || meta["license_evidence_hash"].as_str() != it.license_evidence_hash.as_deref() || meta["license_url"].as_str() != it.license_url.as_deref() || meta["attribution"].as_str() != it.attribution.as_deref() || !meta["verified_at"].as_str().map(|s| !s.is_empty()).unwrap_or(false) { bad("license_meta_json mirror"); }
        if !it.analysis_json.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).map(|v| v.is_object()).unwrap_or(false) { bad("analysis_json"); }
        if !it.argument_json.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).map(|v| v.get("claim").and_then(Value::as_str).map(|x| !x.trim().is_empty()).unwrap_or(false) && v.get("evidence").and_then(Value::as_str).map(|x| !x.trim().is_empty()).unwrap_or(false) && v.get("reasoning").and_then(Value::as_str).map(|x| !x.trim().is_empty()).unwrap_or(false)).unwrap_or(false) { bad("argument_json"); }
        if !it.wording_features_json.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).map(|v| v.is_object()).unwrap_or(false) { bad("wording_features_json"); }
    }
    add!("p8_every_open_item_has_verified_license_attribution_source_and_imrad_fields", license_failures.is_empty() && items_all.len() == total_items, format!("items={} failures={:?} license_ids={:?}", items_all.len(), license_failures.iter().take(12).collect::<Vec<_>>(), license_counts));
    let sum_ok = manifest["license_summary"].as_object().map(|m| m.values().filter_map(Value::as_u64).sum::<u64>() as usize == total_items && m.keys().all(|k| ALLOWED_LICENSES.contains(&k.as_str()))).unwrap_or(false);
    add!("p8_license_summary_only_cc0_or_cc_by_and_sums_to_items", sum_ok, format!("license_summary={}", manifest["license_summary"]));

    // sources.jsonl: every article license must be allow-listed and evidence-hash present.
    let source_rows: Vec<Value> = PACK_SOURCES.lines().filter(|l| !l.trim().is_empty()).filter_map(|l| serde_json::from_str(l).ok()).collect();
    let source_bad: Vec<String> = source_rows.iter().filter(|s| {
        let lic = s["license"]["license_id"].as_str().or_else(|| s["license_id"].as_str()).unwrap_or("");
        !ALLOWED_LICENSES.contains(&lic) || s["license"]["verified_article_level"].as_bool() != Some(true) || !s["license"]["evidence_sha256"].as_str().map(hex64).unwrap_or(false)
    }).map(|s| s["article_id"].as_str().unwrap_or("?").to_string()).collect();
    add!("p8_sources_jsonl_article_level_license_evidence_for_all_articles", source_rows.len() == total_articles && source_bad.is_empty(), format!("source_rows={} bad={:?}", source_rows.len(), source_bad));

    // ---------- FTS + retrieval of builtin open-license candidates ----------
    let fts_count: i64 = conn.query_row("SELECT COUNT(*) FROM reference_items_fts", [], |r| r.get(0)).unwrap();
    let refs_count: i64 = conn.query_row("SELECT COUNT(*) FROM reference_items", [], |r| r.get(0)).unwrap();
    add!("p8_fts_index_covers_all_reference_rows", fts_count == refs_count && fts_count as usize == total_items + norm, format!("fts_rows={} reference_rows={} (open={} + normative={})", fts_count, refs_count, total_items, norm));

    // Pick a sentence_template target and locate it through FTS with a distinctive token from its quote.
    let target = items_all.iter().find(|x| x.pattern_kind.as_deref() == Some("sentence_template")).cloned().unwrap_or_else(|| items_all[0].clone());
    let target_query = first_ascii_words(&target.quote).into_iter().find(|w| {
        let r = retrieval_for(&conn, "req_p8_retrieval_probe", w, Some("builtin_open_license"), None);
        r.candidates.iter().any(|c| c.reference_id == target.id)
    });
    let target_query = target_query.unwrap_or_else(|| target.quote.chars().take(30).collect::<String>());
    let ret1 = retrieval_for(&conn, "req_p8_retrieval_0001", &target_query, Some("builtin_open_license"), None);
    let ret2 = retrieval_for(&conn, "req_p8_retrieval_0001", &target_query, Some("builtin_open_license"), None);
    let cand = ret1.candidates.iter().find(|c| c.reference_id == target.id).cloned();
    let cand_ok = cand.as_ref().map(|c| c.knowledge_pack_version.as_deref() == Some("biomed-open-v1.0.0") && c.license_id == target.license_id && c.license_url == target.license_url && c.attribution == target.attribution && c.source_doi == target.source_doi && c.move_code == target.move_code && c.section_code == target.section_code && c.pattern_kind == target.pattern_kind && c.analysis_json == target.analysis_json && c.argument_json == target.argument_json && c.quote_verified && c.content_version.len() == 64).unwrap_or(false);
    add!("p8_fts_retrieval_returns_open_license_candidate_with_full_metadata", ret1.retrieval_mode == "fts" && cand_ok && ret1.allowed_reference_ids.iter().any(|x| x == &target.id), format!("query={:?} candidates={} target_rank={:?} content_version_len={:?} candidates_total={}", target_query, ret1.candidates.len(), cand.as_ref().map(|c| c.rank), cand.as_ref().map(|c| c.content_version.len()), ret1.total_before_limit));
    add!("p8_retrieval_candidate_set_hash_and_content_version_deterministic", ret1.candidate_set_hash == ret2.candidate_set_hash && ret1.candidates.iter().map(|c| (&c.candidate_id, &c.content_version)).collect::<Vec<_>>() == ret2.candidates.iter().map(|c| (&c.candidate_id, &c.content_version)).collect::<Vec<_>>() && ret1.candidate_set_hash.len() == 64, format!("candidate_set_hash={} candidate_id={:?}", ret1.candidate_set_hash, cand.as_ref().map(|c| &c.candidate_id)));
    let filtered = knowledge::items(&conn, &knowledge::KnowledgeItemFilter { discipline: Some(target.discipline_code.clone().unwrap_or_default()), move_code: target.move_code.clone(), pattern_kind: target.pattern_kind.clone(), query: Some(target_query.clone()), section_code: None, include_disabled: None }).unwrap();
    add!("p8_knowledge_filter_discipline_move_pattern_query", filtered.iter().all(|x| x.discipline_code == target.discipline_code && x.move_code == target.move_code && x.pattern_kind == target.pattern_kind) && filtered.iter().any(|x| x.id == target.id), format!("filtered={} target_present={}", filtered.len(), filtered.iter().any(|x| x.id == target.id)));

    // ---------- disable / re-enable builtin ----------
    let off = reference::set_reference_enabled(&conn, &target.id, false).unwrap();
    let off_items = knowledge::items(&conn, &knowledge::KnowledgeItemFilter::default()).unwrap();
    let off_all = knowledge::items(&conn, &knowledge::KnowledgeItemFilter { include_disabled: Some(true), ..Default::default() }).unwrap();
    let off_ret = retrieval_for(&conn, "req_p8_retrieval_0002", &target_query, Some("builtin_open_license"), None);
    add!("p8_disable_builtin_hides_from_default_list_and_retrieval", !off.is_enabled && !off_items.iter().any(|x| x.id == target.id) && off_all.iter().any(|x| x.id == target.id) && !off_ret.allowed_reference_ids.iter().any(|x| x == &target.id) && !off_ret.candidates.iter().any(|c| c.reference_id == target.id), format!("off_is_enabled={} default_has_target={} include_disabled_has_target={} retrieval_allowed={}", off.is_enabled, off_items.iter().any(|x| x.id == target.id), off_all.iter().any(|x| x.id == target.id), off_ret.allowed_reference_ids.contains(&target.id)));
    let on = reference::set_reference_enabled(&conn, &target.id, true).unwrap();
    let on_ret = retrieval_for(&conn, "req_p8_retrieval_0003", &target_query, Some("builtin_open_license"), None);
    add!("p8_reenable_builtin_restores_retrieval", on.is_enabled && on_ret.allowed_reference_ids.iter().any(|x| x == &target.id), format!("on_is_enabled={} retrieval_allowed={}", on.is_enabled, on_ret.allowed_reference_ids.contains(&target.id)));

    // ---------- visible library view excludes superseded KB versions ----------
    // No update has happened yet; assert the ordinary list has no inactive-version rows.
    let list_all = reference::list_reference_items(&conn, true).unwrap();
    add!("p8_list_reference_items_shows_active_open_items_plus_normative", list_all.iter().any(|x| x.id == target.id) && list_all.iter().filter(|x| x.provenance == "builtin_open_license").count() == total_items, format!("list_all={} open_visible={} total={}", list_all.len(), list_all.iter().filter(|x| x.provenance == "builtin_open_license").count(), total_items));

    // ---------- one-click favorite from reading ----------
    conn.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES('doc_p8_fixture','P8 Evidence Fixture: Treatment Response','fixture.pdf','pdfs/p8-fixture.pdf',?1,1,'ok','user')", params![format!("{:064x}", 0x81u64)]).unwrap();
    let fav_quote = "In this v03favorite cohort, early treatment response was associated with improved survival.";
    let fav = reference::favorite_from_reading(&conn, &reference::FavoriteFromReadingInput {
        document_id: Some("doc_p8_fixture".into()),
        block_id: None,
        session_id: None,
        quote: format!("  {fav_quote}  "),
        source_title: None,
        locator: None,
        pattern_kind: Some("sentence_template".into()),
        function_tags: vec!["result".into()],
        discipline_code: Some("clinical_medicine".into()),
        note: Some("P8 evidence favorite".into()),
    }).unwrap();
    let fav_fts = reference::search_fts_query(&conn, "v03favorite", &reference::QueryFilters::default(), 20).unwrap();
    let fav_ret = retrieval_for(&conn, "req_p8_fav_0001", "v03favorite", Some("manual_entry"), None);
    add!("p8_favorite_from_reading_creates_manual_entry_not_verified", fav.provenance == "manual_entry" && fav.verification_status == "user_supplied_unverified" && fav.quote == fav_quote && fav.source_title == "P8 Evidence Fixture: Treatment Response" && fav.source_document_id.as_deref() == Some("doc_p8_fixture") && fav.pattern_kind.as_deref() == Some("sentence_template") && fav.discipline_code.as_deref() == Some("clinical_medicine") && fav.function_tags_json.contains("result") && fav.user_note.as_deref() == Some("P8 evidence favorite") && fav_fts.contains(&fav.id) && fav_ret.candidates.iter().any(|c| c.reference_id == fav.id), format!("fav_id={} provenance={} verification={} source_title={:?} fts_hit={} retrieval_hit={}", fav.id, fav.provenance, fav.verification_status, fav.source_title, fav_fts.contains(&fav.id), fav_ret.candidates.iter().any(|c| c.reference_id == fav.id)));
    let fav_invalid = reference::favorite_from_reading(&conn, &reference::FavoriteFromReadingInput { document_id: Some("doc_p8_fixture".into()), quote: "x".repeat(1201), ..Default::default() });
    add!("p8_favorite_rejects_over_1200_char_quote", fav_invalid.is_err(), format!("err={:?}", fav_invalid.err()));
    // Ensure a second seed keeps both manual and open-license rows untouched.
    let _ = knowledge::ensure_bundled_pack(&conn).unwrap();
    let fav_after = reference::get_reference_item(&conn, &fav.id).unwrap().is_some();
    let target_after = reference::get_reference_item(&conn, &target.id).unwrap().map(|x| x.is_enabled).unwrap_or(false);
    add!("p8_reseed_preserves_manual_favorite_and_builtin_state", fav_after && target_after, format!("favorite_preserved={} builtin_enabled={}", fav_after, target_after));

    // ---------- argument trio (local-only hints + persistence in learning_events) ----------
    let hints_empty = argument_trio::hints("", "", "");
    let hints_empty_ok = hints_empty["missing"].as_array().map(|a| a.len() == 3 && a.iter().any(|x| x == "claim") && a.iter().any(|x| x == "evidence") && a.iter().any(|x| x == "reasoning")).unwrap_or(false) && hints_empty["ready"] == false && hints_empty["hints"].as_array().map(|a| a.len() >= 3).unwrap_or(false);
    add!("p8_argument_hints_empty_lists_three_missing_fields_without_model", hints_empty_ok, format!("hints={}", hints_empty));
    let saved = argument_trio::save(&conn, &argument_trio::ArgumentTrioInput {
        document_id: "doc_p8_fixture".into(),
        block_id: None,
        session_id: None,
        claim: "早期治疗反应与更好的生存相关。".into(),
        evidence: fav_quote.into(),
        reasoning: "治疗反应是观察到的结果指标，与生存改善同时出现，可作为支持该主张的线索。".into(),
    }).unwrap();
    let loaded = argument_trio::get(&conn, "doc_p8_fixture", None).unwrap();
    let ev_count: i64 = conn.query_row("SELECT COUNT(*) FROM learning_events WHERE dedupe_key LIKE 'argument_trio:doc_p8_fixture%' AND event_type='output_saved'", [], |r| r.get(0)).unwrap();
    let payload: String = conn.query_row("SELECT payload_json FROM learning_events WHERE dedupe_key LIKE 'argument_trio:doc_p8_fixture%' ORDER BY created_at DESC LIMIT 1", [], |r| r.get(0)).unwrap();
    add!("p8_argument_trio_persists_in_learning_events_and_loads", loaded.as_ref().map(|x| x.id == saved.id && x.claim == "早期治疗反应与更好的生存相关。" && x.evidence == fav_quote && !x.reasoning.is_empty()).unwrap_or(false) && ev_count == 1 && payload.contains("argument_trio"), format!("saved_id={} loaded={} learning_events={} payload_has_kind={}", saved.id, loaded.is_some(), ev_count, payload.contains("argument_trio")));
    let saved2 = argument_trio::save(&conn, &argument_trio::ArgumentTrioInput { document_id: "doc_p8_fixture".into(), block_id: None, session_id: None, claim: "修改后的主张：早期反应提示更好的生存。".into(), evidence: fav_quote.into(), reasoning: "仅复述原文中的相关性，不添加因果结论。".into() }).unwrap();
    let ev_count2: i64 = conn.query_row("SELECT COUNT(*) FROM learning_events WHERE dedupe_key LIKE 'argument_trio:doc_p8_fixture%' AND event_type='output_saved'", [], |r| r.get(0)).unwrap();
    let loaded2 = argument_trio::get(&conn, "doc_p8_fixture", None).unwrap();
    add!("p8_argument_trio_save_updates_same_document_row", saved2.id == saved.id && ev_count2 == 1 && loaded2.as_ref().map(|x| x.claim == "修改后的主张：早期反应提示更好的生存。").unwrap_or(false), format!("same_id={} learning_events={} claim_updated={}", saved2.id == saved.id, ev_count2, loaded2.as_ref().map(|x| x.claim.clone()).unwrap_or_default()));
    let bad_doc = argument_trio::save(&conn, &argument_trio::ArgumentTrioInput { document_id: "doc_does_not_exist".into(), block_id: None, session_id: None, claim: "a".into(), evidence: "b".into(), reasoning: "c".into() });
    let bad_block = argument_trio::save(&conn, &argument_trio::ArgumentTrioInput { document_id: "doc_p8_fixture".into(), block_id: Some("blk_missing_0001".into()), session_id: None, claim: "a".into(), evidence: "b".into(), reasoning: "c".into() });
    let hints_full = argument_trio::hints("早期治疗反应与更好的生存相关。", fav_quote, "治疗反应是结果指标，与生存改善同时出现，可作为支持该主张的线索。");
    add!("p8_argument_trio_rejects_unknown_targets_and_ready_hint_is_local", bad_doc.is_err() && bad_block.is_err() && hints_full["ready"] == true && hints_full["missing"].as_array().map(|a| a.is_empty()).unwrap_or(false), format!("bad_doc_err={:?} bad_block_err={:?} ready={} missing={}", bad_doc.err(), bad_block.err(), hints_full["ready"], hints_full["missing"]));

    // ---------- reading validation: term_category + controlled pattern_variants ----------
    let rid = target.id.clone();
    let quote = target.quote.clone();
    let span: String = quote.chars().take(80).collect();
    let expected = reading::ReadingExpected {
        request_id: "req_p8_reading_v03".into(),
        kind: "layers".into(),
        requested_layers: vec!["difficult_words".into(), "structure".into()],
        selection_text: quote.clone(),
        block_text: None,
        block_id: None,
        user_label: None,
        allowed_reference_ids: vec![rid.clone()],
        candidate_quotes: HashMap::from([(rid.clone(), quote.clone())]),
        candidate_pattern_kinds: HashMap::from([(rid.clone(), target.pattern_kind.clone().unwrap_or_else(|| "sentence_template".into()))]),
        eligible_reference_ids: HashSet::from([rid.clone()]),
    };
    let base_output = |category: &str, variant: Option<Value>| -> Value {
        let mut structure = json!({
            "sentence_roles": [{"span": span, "role": "claim", "comment": "测试用句子角色。"}],
            "connection_moves": [],
            "rhetorical_function": "测试该句在论证中的功能。",
            "reading_question": "这句话的作用是什么？",
            "support": ref_support(&rid, &span)
        });
        if let Some(v) = variant {
            structure["pattern_variants"] = json!([v]);
        }
        json!({
            "schema_version": "1.0",
            "skill": "reading_parse",
            "request_id": "req_p8_reading_v03",
            "reference_ids": [rid],
            "grounding_status": "grounded",
            "payload": {
                "kind": "layers",
                "requested_layers": ["difficult_words", "structure"],
                "layers": {
                    "difficult_words": [{
                        "term": "evidence",
                        "surface_form": "evidence",
                        "term_category": category,
                        "context_meaning_zh": "测试用词义，仅用于验证词汇分层校验。",
                        "why_hard": "测试用，不涉及新事实。",
                        "evidence_quote": span,
                        "support": ref_support(&rid, &span)
                    }],
                    "structure": structure
                }
            }
        })
    };
    let ok_categories = ["statistics_general", "domain_specific", "basic_filtered"].iter().all(|cat| reading::validate_reading_parse_output(&base_output(cat, None), &expected).is_ok());
    add!("p8_reading_term_category_three_classes_accepted", ok_categories, "statistics_general / domain_specific / basic_filtered all validate");
    let mut missing_cat = base_output("domain_specific", None);
    missing_cat["payload"]["layers"]["difficult_words"][0].as_object_mut().unwrap().remove("term_category");
    let missing_cat_err = reading::validate_reading_parse_output(&missing_cat, &expected).err().unwrap_or_default();
    add!("p8_reading_missing_term_category_rejected", missing_cat_err.iter().any(|e| e.contains("term_category")), format!("err={:?}", missing_cat_err));

    let good_variant = json!({
        "variant": "A controlled wording variant imitates the candidate's move without adding a new fact.",
        "reference_id": rid,
        "evidence_span": span,
        "pattern_kind": target.pattern_kind,
        "move_code": "R1",
        "note": "P8 evidence controlled imitation"
    });
    let good_out = base_output("domain_specific", Some(good_variant.clone()));
    let good_val = reading::validate_reading_parse_output(&good_out, &expected);
    add!("p8_reading_controlled_variant_bound_to_candidate_accepted", good_val.as_ref().map(|v| v.reference_ids == vec![rid.clone()] && v.grounding_status == "grounded" && v.support_count >= 3).unwrap_or(false), format!("result={:?} err={:?}", good_val.as_ref().map(|v| (&v.reference_ids, &v.grounding_status, v.support_count)), good_val.as_ref().err()));
    let mut bad_number_variant = good_variant.clone();
    bad_number_variant["variant"] = json!("A controlled wording variant reports a 98765% improvement never present in the source.");
    let bad_number = reading::validate_reading_parse_output(&base_output("domain_specific", Some(bad_number_variant)), &expected).err().unwrap_or_default();
    add!("p8_reading_variant_with_new_number_rejected_whole_output", bad_number.iter().any(|e| e.contains("numeric token")), format!("err={:?}", bad_number));
    let mut bad_span_variant = good_variant.clone();
    bad_span_variant["evidence_span"] = json!("this span is not present in the candidate quote at all");
    let bad_span = reading::validate_reading_parse_output(&base_output("domain_specific", Some(bad_span_variant)), &expected).err().unwrap_or_default();
    add!("p8_reading_variant_unbound_evidence_span_rejected", bad_span.iter().any(|e| e.contains("evidence") || e.contains("quote")), format!("err={:?}", bad_span));
    let mut bad_ref_variant = good_variant.clone();
    bad_ref_variant["reference_id"] = json!("ref_kb_unknown_variant_0001");
    let bad_ref = reading::validate_reading_parse_output(&base_output("domain_specific", Some(bad_ref_variant)), &expected).err().unwrap_or_default();
    add!("p8_reading_variant_unknown_reference_rejected", bad_ref.iter().any(|e| e.contains("allowed_reference_ids") || e.contains("eligibility") || e.contains("eligible") || e.contains("candidate snapshot")), format!("err={:?}", bad_ref));
    let mut bad_kind_variant = good_variant.clone();
    bad_kind_variant["pattern_kind"] = json!(if target.pattern_kind.as_deref() == Some("sentence_template") { "exemplar_analysis" } else { "sentence_template" });
    let bad_kind = reading::validate_reading_parse_output(&base_output("domain_specific", Some(bad_kind_variant)), &expected).err().unwrap_or_default();
    add!("p8_reading_variant_pattern_kind_mismatch_rejected", bad_kind.iter().any(|e| e.contains("pattern_kind")), format!("err={:?}", bad_kind));

    // ---------- write evidence ----------
    let passed = checks.iter().filter(|c| c["passed"] == true).count();
    let out = json!({
        "schema_version": "p8-v03-backend-evidence.v1",
        "generated_at_epoch_ms": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis(),
        "checks_total": checks.len(),
        "checks_passed": passed,
        "all_checks_pass": passed == checks.len(),
        "checks": checks,
        "pack": {
            "version": status["activeVersion"],
            "items": total_items,
            "articles": total_articles,
            "license_counts_from_rows": license_counts,
            "manifest_counts": manifest["counts"],
            "license_summary": manifest["license_summary"],
            "target": status["target"],
            "files": files.iter().map(|f| json!({"path": f["path"], "sha256": f["sha256"], "bytes": f["bytes"]})).collect::<Vec<_>>(),
            "manifest_sha256": reference::sha256_hex(PACK_MANIFEST.as_bytes())
        },
        "retrieval": {"query": target_query, "candidate_set_hash": ret1.candidate_set_hash, "candidates": ret1.candidates.len(), "target_reference_id": target.id, "target_rank": cand.as_ref().map(|c| c.rank), "target_candidate_id": cand.as_ref().map(|c| &c.candidate_id), "content_version": cand.as_ref().map(|c| &c.content_version)},
        "favorite": {"id": fav.id, "provenance": fav.provenance, "verification_status": fav.verification_status, "source_title": fav.source_title},
        "argument_trio": {"id": saved.id, "learning_events": ev_count2, "hints_ready_full": hints_full["ready"]},
        "reading_validation": {"candidate_id": target.id, "pattern_kind": target.pattern_kind, "validated_support_count": good_val.as_ref().ok().map(|v| v.support_count)},
        "notes": [
            "Fresh temp profile; no user data, no real provider key, no network calls, no OS credential store touched.",
            "All open-license metadata checks read the seeded rows from reference_items; the manifest and files are the embedded bundled pack.",
            "Quote/number/pattern-variant validation uses synthetic model output; no real model call is made."
        ]
    });
    let out_path = out_dir.join("p8-backend-evidence.json");
    std::fs::write(&out_path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
    println!("p8 backend evidence: {}/{} checks passed -> {}", passed, checks.len(), out_path.display());
    for c in out["checks"].as_array().unwrap() {
        if c["passed"] != true { println!("FAIL {} :: {}", c["id"], c["detail"]); }
    }
    if passed != checks.len() { std::process::exit(1); }
}
